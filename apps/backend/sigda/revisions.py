"""Versioned OPS content, distinct from the service routing and correction journals."""
from hashlib import sha256

from django import forms
from django.core.exceptions import PermissionDenied
from django.db import transaction
from django.db.models import F
from django.shortcuts import get_object_or_404, redirect
from django.utils import timezone
from django.contrib.auth.decorators import login_required
from django.views.decorators.cache import never_cache
from django.views.decorators.http import require_POST

from .composition_schema import COMMON_FIELDS, IDENTITY_FIELDS, MODELS
from .models import CorrectionRequest, DocumentRequest, DocumentRevision, RequestEvent, ValidationTask
from .roles import SUPERVISORS, role_for
from .usage import log_usage


Status = DocumentRequest.Status
LABELS = {
    'kind': 'Modèle', 'wording': 'Style rédactionnel', 'agent_id': 'Dossier agent', 'text': 'Corps du document',
    **{field['key']: field['label'] for field in COMMON_FIELDS + IDENTITY_FIELDS},
    **{field['key']: field['label'] for model in MODELS.values() for field in model['fields']},
}


def values(snapshot):
    fields = {**snapshot['data'], 'text': snapshot['text']}
    if MODELS.get(fields.get('kind'), {}).get('subject') != 'agent':
        # Older snapshots could include a stale, hidden selector value.
        fields.pop('agent_id', None)
    return fields


def changes_between(before, after):
    previous, current = values(before), values(after)
    return [
        {'label': LABELS.get(key, key), 'field': key, 'before': previous.get(key, ''), 'after': current.get(key, '')}
        for key in sorted(previous.keys() | current.keys())
        if previous.get(key, '') != current.get(key, '')
    ]


def authentic(record):
    from .workflow import payload_digest
    if not record.payload or payload_digest(record.payload) != record.payload_hash:
        return False
    if record.status == Status.APPROVED and (
            not record.issued_pdf or sha256(bytes(record.issued_pdf)).hexdigest() != record.issued_hash):
        return False
    current = record.revisions.filter(revision=record.revision).first()
    return current is None or (current.snapshot_hash == record.payload_hash and current.snapshot == record.payload)


def can_correct(record):
    return (record.status in {Status.DRAFT, Status.APPROVED} and bool(record.payload)
            and not hasattr(record, 'rectification'))


def context(record, role):
    from .workflow import payload_digest
    corrections = list(record.corrections.select_related(
        'requested_by', 'resolved_revision__author', 'resolved_revision__request'
    ).defer('resolved_revision__request__issued_pdf'))
    pending = next((item for item in corrections if not item.resolved_revision_id), None)
    revisions = list(record.revisions.select_related('author'))
    for item in revisions:
        data = item.snapshot.get('data') if isinstance(item.snapshot, dict) else None
        item.verified = (isinstance(data, dict) and bool(data) and isinstance(item.snapshot.get('text'), str)
                         and payload_digest(item.snapshot) == item.snapshot_hash)
        item.fields = [(LABELS.get(k, k), v) for k, v in data.items()] if item.verified else []
    return {
        'corrections': corrections, 'pending_correction': pending,
        'may_request_correction': role in SUPERVISORS and not pending and can_correct(record),
        'may_rectify': role == 'OPS' and record.status == Status.APPROVED and can_correct(record),
        'revisions': revisions, 'missing_revisions': max(0, record.revision - len(revisions)),
    }


class CorrectionForm(forms.Form):
    revision = forms.IntegerField(min_value=1)
    correction_version = forms.IntegerField(min_value=0)
    document_status = forms.ChoiceField(choices=Status.choices)
    reason = forms.CharField(max_length=2000, error_messages={'required': 'Précisez la correction demandée à OPS.'})


@never_cache
@login_required
@require_POST
def request_correction(request, pk):
    from .workflow import render_detail, visible_requests
    role = role_for(request.user)
    if role not in SUPERVISORS:
        raise PermissionDenied
    record = get_object_or_404(visible_requests(request.user), pk=pk)
    if request.user.pk == record.owner_id:
        raise PermissionDenied
    form = CorrectionForm(request.POST)
    if not form.is_valid():
        return render_detail(request, record, correction_error=next(iter(form.errors.values()))[0], status=400)
    data = form.cleaned_data
    if (can_correct(record) and authentic(record) and data['document_status'] == record.status and
            data['revision'] == record.revision and data['correction_version'] == record.correction_version):
        with transaction.atomic():
            changed = DocumentRequest.objects.filter(
                pk=record.pk, revision=data['revision'], status=data['document_status'],
                correction_version=data['correction_version'], payload_hash=record.payload_hash,
                rectification__isnull=True,
            ).exclude(pk__in=CorrectionRequest.objects.filter(
                resolved_revision__isnull=True).values('request_id')).update(
                correction_version=F('correction_version') + 1)
            if changed:
                CorrectionRequest.objects.create(
                    request=record, revision=record.revision, version=data['correction_version'] + 1,
                    requested_by=request.user, requester_role=role, reason=data['reason'])
                log_usage(request.user, 'request_correction', record)
                request.session['sigda-feedback'] = 'La demande de correction est visible par OPS.'
                return redirect('request_detail', pk=pk)
    record.refresh_from_db()
    return render_detail(request, record, status=409, correction_error=(
        'Le dossier a changé, une correction est déjà demandée ou cette version est indisponible. Relisez le suivi.'))


def save_snapshot(user, snapshot, reason, correction_version, source_id):
    """Called inside the same transaction as optional direct finalisation."""
    from .workflow import Conflict, new_task, payload_digest
    now = timezone.now()
    digest = payload_digest(snapshot)
    records = DocumentRequest.objects.select_for_update()
    record = records.filter(pk=snapshot['id'], owner=user).first()
    source = None
    changes = []
    if record:
        if record.status != Status.DRAFT or not authentic(record):
            raise Conflict
        if record.rectifies_id and record.document_key != snapshot['data']['kind']:
            raise ValueError('Le rectificatif doit conserver le modèle du document d’origine.')
        if not source_id and record.correction_version != correction_version:
            raise Conflict
        if record.payload == snapshot:
            return record, False
        if record.revision != snapshot.get('base_revision') or record.correction_version != correction_version or source_id:
            raise Conflict
        changes = changes_between(record.payload, snapshot)
        if not changes:
            return record, False
        source = record
        if not record.revisions.filter(revision=record.revision).exists():
            # A recoverable import made after the migration, with no claimed author or date.
            DocumentRevision.objects.create(
                request=record, revision=record.revision, snapshot=record.payload, snapshot_hash=record.payload_hash,
                recovered=True, reason='Version importée disponible avant modification.')
        updated = dict(payload=snapshot, payload_hash=digest, document_key=snapshot['data']['kind'],
                       revision=record.revision + 1, updated_at=now)
        if not records.filter(pk=record.pk, owner=user, status=Status.DRAFT, revision=record.revision,
                              payload_hash=record.payload_hash, correction_version=correction_version).update(**updated):
            raise Conflict
        for key, value in updated.items():
            setattr(record, key, value)
        record.tasks.filter(stage='OPS', state=ValidationTask.State.PENDING).update(
            snapshot_hash=digest, revision=record.revision)
        event, action, description = 'updated', 'draft_update', 'Nouvelle révision enregistrée par OPS.'
    else:
        if snapshot.get('base_revision'):
            raise Conflict
        if source_id:
            source = records.filter(pk=source_id, owner=user, status=Status.APPROVED).first()
            if not source or not can_correct(source) or not authentic(source):
                raise Conflict
            changes = changes_between(source.payload, snapshot)
            if not changes or source.document_key != snapshot['data']['kind']:
                raise ValueError('Modifiez les informations du document en conservant son modèle.')
            if not records.filter(pk=source.pk, owner=user, status=Status.APPROVED,
                                  correction_version=correction_version, payload_hash=source.payload_hash).update(
                                      correction_version=F('correction_version') + 1):
                raise Conflict
        record = DocumentRequest.objects.create(
            pk=snapshot['id'], owner=user, document_key=snapshot['data']['kind'], agent_key='saisie',
            payload=snapshot, payload_hash=digest, rectifies=source)
        new_task(record, 'OPS', user, user)
        event, action, description = 'created', 'draft_create', 'Création du document par OPS.'
        if source:
            description = f"Rectificatif du document {source.payload['reference']}. L’original est conservé."
            log_usage(user, 'rectify', record)
    pending = source.corrections.filter(resolved_revision__isnull=True).first() if source else None
    if pending and not source_id:
        description = f'Réponse à la demande de correction de la révision {pending.revision}.'
    version = DocumentRevision.objects.create(
        request=record, revision=record.revision, author=user, saved_at=now, reason=reason or description,
        snapshot=snapshot, snapshot_hash=digest, changes=changes)
    if pending:
        if not CorrectionRequest.objects.filter(pk=pending.pk, resolved_revision__isnull=True).update(
                resolved_revision=version):
            raise Conflict
        log_usage(user, 'resolve_correction', source)
    RequestEvent.objects.create(request=record, actor=user, actor_role='OPS', event_type=event,
                                status=Status.DRAFT, note=description)
    log_usage(user, action, record)
    return record, True
