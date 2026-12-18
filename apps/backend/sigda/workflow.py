from hashlib import sha256
import json

from django import forms
from django.contrib.auth import get_user_model
from django.contrib.auth.decorators import login_required
from django.core.exceptions import PermissionDenied
from django.core.paginator import Paginator
from django.db import transaction
from django.db.models import OuterRef, Q, Subquery
from django.db.models.functions import Coalesce, Greatest
from django.http import Http404
from django.shortcuts import get_object_or_404, redirect, render
from django.urls import path
from django.utils import timezone
from django.views.decorators.cache import never_cache
from django.views.decorators.http import require_POST, require_safe

from .catalog import AGENTS, DOCUMENT_TYPES
from .models import DocumentRequest, RequestEvent, RoutingEvent, ValidationTask
from .roles import SUPERVISORS, role_for
from .service_policy import policy

REVIEW_PERMISSION = 'sigda.review_documentrequest'
Status = DocumentRequest.Status
Tracking = DocumentRequest.TrackingState
STAGES = {Status.DRAFT: 'OPS', Status.SUBMITTED: 'COORD', Status.AP: 'AP', Status.DIRCAB: 'DIRCAB'}
NEXT = {Status.DRAFT: ('COORD', Status.SUBMITTED), Status.SUBMITTED: ('AP', Status.AP), Status.AP: ('DIRCAB', Status.DIRCAB)}


def payload_digest(payload):
    return sha256(json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


def visible_requests(user):
    records = DocumentRequest.objects.select_related('owner')
    role = role_for(user)
    if role in SUPERVISORS:
        return records
    return records.filter(owner=user) if role == 'OPS' else records.none()


def register_entries(user):
    # Keep the PDF blob out of list views, with just the current annotation.
    latest = RoutingEvent.objects.filter(request_id=OuterRef('pk')).order_by('-version')
    return visible_requests(user).defer('issued_pdf').annotate(
        latest_annotation=Subquery(latest.values('annotation')[:1]),
        noted_revision=Subquery(latest.values('revision')[:1]),
        last_change=Greatest('updated_at', Coalesce('tracking_updated_at', 'updated_at')),
    ).order_by('-last_change', 'id')


def catalog_labels(record):
    agent = AGENTS.get(record.agent_key)
    document = DOCUMENT_TYPES.get(record.document_key)
    data = record.payload.get('data', {})
    return (data.get('name') or data.get('item') or data.get('subject') or (agent.name if agent else record.agent_key), document.title if document else record.document_key)


def eligible_users(role, record, actor):
    previous = record.tasks.filter(cycle=record.cycle, state=ValidationTask.State.APPROVED).values_list('assignee_id', flat=True)
    users = get_user_model().objects.filter(is_active=True, groups__name='SIGDA_' + role).exclude(pk=record.owner_id).exclude(pk=actor.pk).exclude(pk__in=previous).distinct()
    return [user for user in users if role_for(user) == role]


class DecisionForm(forms.Form):
    revision = forms.IntegerField(min_value=1, widget=forms.HiddenInput)
    cycle = forms.IntegerField(min_value=0, widget=forms.HiddenInput)
    assignee = forms.ModelChoiceField(label='Utilisateur chargé de la prochaine étape', queryset=get_user_model().objects.none(), required=False)
    due_at = forms.DateTimeField(label='Échéance de la prochaine tâche (facultative)', required=False, widget=forms.DateTimeInput(attrs={'type': 'datetime-local'}))
    note = forms.CharField(label='Commentaire ou motif du retour', max_length=350, required=False, widget=forms.Textarea(attrs={'rows': 3}))

    def __init__(self, *args, record, actor, **kwargs):
        super().__init__(*args, **kwargs)
        self.initial.update(revision=record.revision, cycle=record.cycle)
        target = NEXT.get(record.status, (None, None))[0]
        self.target_role = target
        if target:
            ids = [user.pk for user in eligible_users(target, record, actor)]
            self.fields['assignee'].queryset = get_user_model().objects.filter(pk__in=ids)
            self.fields['assignee'].label = f'Confier la tâche à un utilisateur {target}'
            if len(ids) == 1:
                self.initial['assignee'] = ids[0]
        else:
            self.fields.pop('assignee')
            self.fields.pop('due_at')


class FinalizeForm(forms.Form):
    revision = forms.IntegerField(min_value=1, widget=forms.HiddenInput)
    cycle = forms.IntegerField(min_value=0, widget=forms.HiddenInput)


def task_for(record):
    return record.tasks.filter(state=ValidationTask.State.PENDING).select_related('assignee', 'assigned_by').first()


def new_task(record, stage, assignee, actor, due_at=None):
    return ValidationTask.objects.create(request=record, stage=stage, assignee=assignee, assigned_by=actor, cycle=record.cycle, revision=record.revision, snapshot_hash=record.payload_hash, due_at=due_at)


class TrackingForm(forms.Form):
    document_status = forms.ChoiceField(choices=Status.choices, widget=forms.HiddenInput)
    revision = forms.IntegerField(min_value=1, widget=forms.HiddenInput)
    tracking_version = forms.IntegerField(min_value=0, widget=forms.HiddenInput)
    destination = forms.CharField(label='Destination', max_length=200, widget=forms.TextInput(
        attrs={'list': 'tracking-destinations', 'placeholder': 'Service, bureau ou personne destinataire'}))
    state = forms.ChoiceField(label='État du traitement', choices=[
        (Tracking.IN_PROGRESS, 'En cours'), (Tracking.PROCESSED, 'Traité')])
    annotation = forms.CharField(label='Annotation', max_length=2000, required=False,
        help_text='Obligatoire pour un dossier traité ou pour motiver sa réouverture.',
        widget=forms.Textarea(attrs={'rows': 3, 'placeholder': 'Suite donnée, instruction ou motif de réouverture'}))

    def __init__(self, *args, record, **kwargs):
        super().__init__(*args, **kwargs)
        self.record = record
        self.initial.update(revision=record.revision, tracking_version=record.tracking_version, document_status=record.status,
                            destination=record.destination,
                            state=Tracking.PROCESSED if record.tracking_state == Tracking.PROCESSED else Tracking.IN_PROGRESS)

    def clean_destination(self):
        value = self.cleaned_data['destination']
        if any(ord(char) < 32 for char in value):
            raise forms.ValidationError('Indiquez la destination sur une seule ligne.')
        return value

    def clean(self):
        data = super().clean()
        if not self.errors and not data['annotation']:
            if data['state'] == Tracking.PROCESSED:
                self.add_error('annotation', 'Indiquez la suite donnée au dossier.')
            elif self.record.tracking_state == Tracking.PROCESSED:
                self.add_error('annotation', 'Précisez le motif de réouverture.')
            elif data['destination'] == self.record.destination and data['state'] == self.record.tracking_state:
                self.add_error('annotation', 'Ajoutez une annotation ou changez la destination.')
        return data


@never_cache
@login_required
@require_safe
def queue(request):
    role = role_for(request.user)
    if role is None:
        raise PermissionDenied
    records = register_entries(request.user)
    query = request.GET.get('q', '').strip()[:200]
    state = request.GET.get('state', '')
    if state in Tracking.values:
        records = records.filter(tracking_state=state)
    if query:
        models = [key for key, model in DOCUMENT_TYPES.items() if query.casefold() in model.title.casefold()]
        records = records.filter(Q(document_key__in=models) | Q(payload__reference__icontains=query) |
            Q(payload__data__name__icontains=query) | Q(payload__data__item__icontains=query) |
            Q(payload__data__subject__icontains=query) | Q(owner__username__icontains=query) |
            Q(destination__icontains=query))
    page = Paginator(records, 20).get_page(request.GET.get('page'))
    return render(request, 'workflow/queue.html', {
        'current_view': 'requests', 'current_label': 'Registre du Dircab', 'page': page,
        'rows': [(record, *catalog_labels(record)) for record in page],
        'query': query, 'state': state, 'states': Tracking.choices,
        'assigned_tasks': ValidationTask.objects.filter(assignee=request.user, state=ValidationTask.State.PENDING,
            stage=role, request__in=visible_requests(request.user)).exclude(stage='OPS').select_related(
            'request', 'assigned_by').defer('request__issued_pdf'),
    })


@never_cache
@login_required
@require_POST
def track(request, pk):
    from .usage import log_usage
    role = role_for(request.user)
    if role not in SUPERVISORS:
        raise PermissionDenied
    record = get_object_or_404(visible_requests(request.user), pk=pk)
    form = TrackingForm(request.POST, record=record)
    valid = form.is_valid()
    data = form.cleaned_data
    stale = (data.get('document_status', record.status) != record.status or
             data.get('tracking_version', record.tracking_version) != record.tracking_version or
             data.get('revision', record.revision) != record.revision)
    if not valid and not stale:
        return render_detail(request, record, tracking_form=form, status=400)
    if not stale:
        version = record.tracking_version + 1
        with transaction.atomic():
            changed = DocumentRequest.objects.filter(
                pk=record.pk, tracking_version=record.tracking_version, revision=record.revision, status=record.status
            ).update(tracking_version=version, tracking_updated_at=timezone.now(),
                     tracking_state=data['state'], destination=data['destination'])
            if changed:
                RoutingEvent.objects.create(
                    request=record, version=version, revision=record.revision, actor=request.user,
                    actor_role=role, state=data['state'], destination=data['destination'],
                    annotation=data['annotation'])
                log_usage(request.user, 'process' if data['state'] == Tracking.PROCESSED else 'route', record)
                request.session['sigda-feedback'] = 'Suivi du dossier enregistré.'
                return redirect('request_detail', pk=record.pk)
        record.refresh_from_db()
    return render_detail(request, record, tracking_conflict=True, status=409)


def render_detail(request, record, form=None, conflict=False, status=200, tracking_form=None, tracking_conflict=False):
    from .document_identity import composed_identity
    from .document_integrity import link_for
    dna=composed_identity(record.payload,str(record.pk),record.revision) if record.payload else None
    task = task_for(record)
    role = role_for(request.user)
    assigned = task and task.assignee_id == request.user.pk and task.stage == role
    can_finalize = role == 'OPS' and record.owner_id == request.user.pk and record.status in STAGES and bool(record.payload)
    return render(request, 'workflow/detail.html', {'current_view': 'requests', 'current_label': 'Registre du Dircab', 'record': record,
        'agent_label': catalog_labels(record)[0], 'document_label': catalog_labels(record)[1], 'events': record.events.select_related('actor'),
        'tasks': record.tasks.select_related('assignee', 'assigned_by'), 'active_task': task,
        'can_finalize': can_finalize,
        'tracking_form': (tracking_form or TrackingForm(record=record)) if role in SUPERVISORS else None,
        'tracking_conflict': tracking_conflict,
        'routing_events': record.routing_events.select_related('actor'),
        'can_review': bool(assigned and role in SUPERVISORS and record.owner_id != request.user.pk and record.status in STAGES),
        'can_edit': record.owner_id == request.user.pk and role == 'OPS' and record.status == Status.DRAFT,
        'can_reject': bool(assigned and role == 'DIRCAB'), 'can_print': bool(record.status == Status.APPROVED and record.issued_pdf),
        'decision_form': form if form is not None else FinalizeForm(initial={'revision':record.revision,'cycle':record.cycle}) if can_finalize else DecisionForm(record=record, actor=request.user) if assigned else None, 'conflict': conflict,
        'dna':dna,'integrity_url':link_for(request,record,dna) if dna else '',
        'accesses': record.accesses.filter(action='final_pdf_open').select_related('actor').order_by('-created_at')[:20],
        'integrity_checks':record.accesses.filter(action='integrity_check').select_related('actor').order_by('-created_at')[:20]}, status=status)


@never_cache
@login_required
@require_safe
def detail(request, pk):
    return render_detail(request, get_object_or_404(visible_requests(request.user), pk=pk))


class Conflict(Exception):
    pass


def finalize_record(request, record):
    """Archive this OPS-owned revision directly, without hierarchical approvals."""
    if role_for(request.user) != 'OPS' or record.owner_id != request.user.pk:
        raise PermissionDenied('Seul OPS peut finaliser ses propres documents.')
    if policy()['expired']:
        raise PermissionDenied('La validité est échue. La finalisation nécessite un renouvellement.')
    if record.status not in STAGES or record.issued_pdf or not record.payload or payload_digest(record.payload) != record.payload_hash:
        raise Conflict
    from .composition import render_composed
    from .document_integrity import base_link
    archived = render_composed(record.payload,document_id=str(record.pk),revision=record.revision,verification_url=base_link(request,record.pk))
    now = timezone.now()
    updates = {'status':Status.APPROVED,'issued_pdf':archived,'issued_hash':sha256(archived).hexdigest(),'issued_at':now,'updated_at':now}
    with transaction.atomic():
        if not DocumentRequest.objects.filter(pk=record.pk,status=record.status,revision=record.revision,cycle=record.cycle,payload_hash=record.payload_hash).update(**updates):
            raise Conflict
        record.tasks.filter(state=ValidationTask.State.PENDING).update(state=ValidationTask.State.COMPLETED,completed_at=now,note='Clôturée : finalisation directe par OPS, sans validation hiérarchique.')
        RequestEvent.objects.create(request=record,actor=request.user,actor_role='OPS',event_type='finalize',status=Status.APPROVED,note='Document finalisé directement par OPS ; impression autorisée sans validation hiérarchique.')
        from .usage import log_usage
        log_usage(request.user,'finalize',record)
    for key,value in updates.items():setattr(record,key,value)
    return record


@never_cache
@login_required
@require_POST
def transition(request, pk):
    if role_for(request.user) is None:
        raise PermissionDenied
    record = get_object_or_404(visible_requests(request.user), pk=pk)
    if request.POST.get('action') == 'finalize':
        if role_for(request.user) != 'OPS' or record.owner_id != request.user.pk:
            raise PermissionDenied('Seul OPS peut finaliser ses propres documents.')
        direct = FinalizeForm(request.POST)
        if not direct.is_valid():return render_detail(request,record,form=direct,status=400)
        if direct.cleaned_data != {'revision':record.revision,'cycle':record.cycle}:
            return render_detail(request,record,conflict=True,status=409)
        try:finalize_record(request,record)
        except Conflict:
            record.refresh_from_db()
            return render_detail(request,record,conflict=True,status=409)
        except ValueError as error:
            direct.add_error(None,str(error))
            return render_detail(request,record,form=direct,status=400)
        request.session['sigda-feedback']='Document finalisé par OPS : le PDF final est disponible pour impression.'
        return redirect('request_detail',pk=record.pk)
    form = DecisionForm(request.POST, record=record, actor=request.user)
    action = request.POST.get('action')
    role = role_for(request.user)
    task = task_for(record)
    if not task or task.assignee_id != request.user.pk or task.stage != role or role != STAGES.get(record.status):
        raise PermissionDenied('Cette tâche ne vous est pas attribuée.')
    if role != 'OPS' and record.owner_id == request.user.pk:
        raise PermissionDenied('Une personne ne peut pas valider son propre document.')
    if action not in ({'submit'} if role == 'OPS' else {'approve', 'return', 'reject'} if role == 'DIRCAB' else {'approve', 'return'}):
        raise Http404
    if not form.is_valid():
        return render_detail(request, record, form=form, status=400)
    data = form.cleaned_data
    if data['revision'] != record.revision or data['cycle'] != record.cycle:
        return render_detail(request, record, conflict=True, status=409)
    if action in {'return', 'reject'} and not data['note'].strip():
        form.add_error('note', 'Le motif est obligatoire pour un retour ou un refus.')
    if action in {'submit', 'approve'} and form.target_role and not data.get('assignee'):
        form.add_error('assignee', 'Choisissez la personne responsable de la prochaine étape.')
    if form.errors:
        return render_detail(request, record, form=form, status=400)
    if not record.payload or payload_digest(record.payload) != record.payload_hash or task.snapshot_hash != record.payload_hash or task.revision != record.revision:
        return render_detail(request, record, conflict=True, status=409)
    if action == 'submit' and policy()['expired']:
        form.add_error(None, 'La validité est échue. Une nouvelle soumission requiert le renouvellement par la maintenance.')
        return render_detail(request, record, form=form, status=403)
    before = record.status
    after = Status.DRAFT if action == 'return' else Status.REJECTED if action == 'reject' else NEXT[before][1] if before in NEXT else Status.APPROVED
    now = timezone.now()
    updates = {'status': after, 'updated_at': now}
    if action == 'submit':
        updates['cycle'] = record.cycle + 1
    if after == Status.APPROVED:
        approvals = record.tasks.filter(cycle=record.cycle, state=ValidationTask.State.APPROVED, stage__in=['COORD', 'SECAD', 'AP'], snapshot_hash=record.payload_hash, revision=record.revision)
        # Completed legacy approvals retain their original actor role.
        stages = set(approvals.values_list('stage', flat=True))
        if 'AP' not in stages or not stages.intersection({'COORD', 'SECAD'}):
            return render_detail(request, record, conflict=True, status=409)
        from .composition import render_composed
        from .document_integrity import base_link
        archived = render_composed(record.payload,document_id=str(record.pk),revision=record.revision,verification_url=base_link(request,record.pk))
        updates.update(issued_pdf=archived, issued_hash=sha256(archived).hexdigest(), issued_at=now)
    try:
        with transaction.atomic():
            if not DocumentRequest.objects.filter(pk=record.pk, status=before, revision=record.revision, cycle=record.cycle).update(**updates):
                raise Conflict
            task.state = ValidationTask.State.RETURNED if action == 'return' else ValidationTask.State.REJECTED if action == 'reject' else ValidationTask.State.COMPLETED if action == 'submit' else ValidationTask.State.APPROVED
            task.note = data['note']; task.completed_at = now
            task.save(update_fields=['state', 'note', 'completed_at'])
            for key, value in updates.items():
                setattr(record, key, value)
            if action == 'return':
                new_task(record, 'OPS', record.owner, request.user)
            elif after not in {Status.APPROVED, Status.REJECTED}:
                new_task(record, STAGES[after], data['assignee'], request.user, data.get('due_at'))
            label = {'submit': 'Soumission à la coordinatrice', 'approve': 'Validation finale' if role == 'DIRCAB' else f'Contrôle / visa {role}', 'return': f'Retour à OPS par {role}', 'reject': 'Refus final DIRCAB'}[action]
            RequestEvent.objects.create(request=record, actor=request.user, actor_role=role, event_type=action, status=after, note=f'{label}. {data["note"]}'.strip())
            from .usage import log_usage
            log_usage(request.user, action, record)
    except Conflict:
        record.refresh_from_db()
        return render_detail(request, record, conflict=True, status=409)
    request.session['sigda-feedback'] = 'Validation finale enregistrée : l’impression est autorisée.' if after == Status.APPROVED else 'Étape enregistrée et responsabilités actualisées.'
    return redirect('request_detail', pk=record.pk)


urlpatterns = [
    path('', queue, name='request_queue'),
    path('<uuid:pk>/', detail, name='request_detail'),
    path('<uuid:pk>/decision/', transition, name='request_transition'),
    path('<uuid:pk>/suivi/', track, name='request_tracking'),
]
