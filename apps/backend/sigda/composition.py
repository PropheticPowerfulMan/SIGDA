from datetime import date, time
from uuid import UUID, uuid4

from django import forms
from django.contrib.auth.decorators import login_required
from django.core import signing
from django.db import IntegrityError, transaction
from django.http import Http404, HttpResponse, HttpResponseForbidden, JsonResponse
from django.shortcuts import get_object_or_404, redirect, render
from django.urls import reverse
from django.utils import timezone
from django.views.decorators.cache import never_cache
from django.views.decorators.http import require_http_methods, require_POST, require_safe

from .catalog import DOCUMENT_TYPES, format_date
from .composition_schema import COMMON_FIELDS, IDENTITY_FIELDS, MODELS, OPENINGS, CLOSINGS, SERVICES, compose_agent, compose_text
from .models import AgentRecord, DocumentRequest, DocumentAccess
from .revisions import authentic, can_correct, changes_between, save_snapshot
from .roles import require_ops
from .usage import log_usage
from .pdf import render_pdf
from .preview import render_preview
from .service_policy import creation_allowed
from .wording import STYLES


def agent_data(record):
    return {"id": str(record.pk), **{key: getattr(record, key) for key in ("name", "registration", "service", "job", "grade")}}


class AgentForm(forms.ModelForm):
    service = forms.ChoiceField(label="Service d’affectation", choices=[(value, value) for value in SERVICES])
    class Meta:
        model = AgentRecord
        fields = ("name", "registration", "service", "job", "grade")
        labels = {item["key"]: item["label"] for item in IDENTITY_FIELDS}

    def clean_registration(self):
        return self.cleaned_data["registration"].strip().upper()

    def clean(self):
        data = super().clean()
        for key, value in data.items():
            if isinstance(value, str) and any(ord(char) < 32 for char in value):
                self.add_error(key, "Saisissez cette donnée sur une seule ligne.")
        return data


class CompositionForm(forms.Form):
    kind = forms.ChoiceField(choices=[(key, model.title) for key, model in DOCUMENT_TYPES.items()])
    wording = forms.ChoiceField(choices=list(STYLES.items()))
    agent_id = forms.UUIDField(required=False)

    def __init__(self, data, *, user):
        super().__init__(data)
        self.user = user
        schema = MODELS.get(data.get("kind"), MODELS["attestation-service"])
        if schema["subject"] != "agent":
            # A hidden agent selector must have no influence on service or item documents.
            self.fields.pop("agent_id")
        for spec in COMMON_FIELDS + schema["fields"]:
            options = {"required": spec["key"] != "signatory", "label": spec["label"]}
            cls = {"date": forms.DateField, "time": forms.TimeField, "number": forms.IntegerField}.get(spec["type"], forms.CharField)
            if cls is forms.CharField:
                options["max_length"] = spec["max"]
            if cls is forms.IntegerField:
                options.update(min_value=1, max_value=999)
            self.fields[spec["key"]] = cls(**options)

    def clean(self):
        data = super().clean()
        for key, value in list(data.items()):
            if isinstance(value, str):
                data[key] = value.replace("\r\n", "\n").replace("\r", "\n")
                if key not in {"instructions", "objective"} and any(ord(char) < 32 for char in data[key]):
                    self.add_error(key, "Saisissez cette donnée sur une seule ligne.")
        schema = MODELS.get(data.get("kind"))
        if not schema:
            return data
        if schema["subject"] == "agent":
            record = AgentRecord.objects.filter(pk=data.get("agent_id"), owner=self.user).first()
            if record is None:
                self.add_error("agent_id", "Choisissez un dossier enregistré. Pour un ajout ou une correction, contactez la maintenance.")
            else:
                data.update({spec["key"]: getattr(record, spec["key"]) for spec in IDENTITY_FIELDS})
        for start, end in (("mission_start", "mission_end"), ("from_time", "to_time")):
            if data.get(start) and data.get(end) and data[end] < data[start]:
                self.add_error(end, "La fin doit être postérieure ou égale au début.")
        return data


@never_cache
@login_required
@require_safe
@require_ops
def page(request):
    editing = None
    rectifying = bool(request.GET.get("rectify"))
    if rectifying or request.GET.get("draft"):
        try:
            identifier = UUID(request.GET['rectify' if rectifying else 'draft'])
        except (ValueError, TypeError):
            raise Http404
        editing = get_object_or_404(DocumentRequest, pk=identifier, owner=request.user,
            status=DocumentRequest.Status.APPROVED if rectifying else DocumentRequest.Status.DRAFT)
        if not can_correct(editing) or not authentic(editing):
            return redirect('request_detail', pk=identifier)
    return render(request, "compose.html", {"current_view": "compose", "current_label": "Créer un document",
        "composition_schema": {"models": MODELS, "identity": IDENTITY_FIELDS, "common": COMMON_FIELDS,
                               "openings": OPENINGS, "closings": CLOSINGS},
        "composition_models": {key: {"title": model.title, "category": model.category} for key, model in DOCUMENT_TYPES.items()},
        "composition_styles": STYLES,
        "composition_agents": [agent_data(record) for record in AgentRecord.objects.filter(owner=request.user)],
        "today": timezone.localdate().isoformat(), "initial_model": request.GET.get("type", "attestation-service"),
        "initial_agent": request.GET.get("agent", ""), "editing_request": editing,
        "rectifying": rectifying,
        "pending_correction": editing.corrections.filter(resolved_revision__isnull=True).first() if editing else None,
        "initial_data": editing.payload.get("data", {}) if editing else {}})


@never_cache
@login_required
@require_POST
def save_agent(request):
    return JsonResponse({'error': 'La base agents est administrée par l’équipe de maintenance. Ouvrez Maintenance et assistance pour demander un ajout ou une correction.'}, status=403)


def render_composed(snapshot, preview_only=False, document_id=None, revision=None, verification_url=None):
    from .document_identity import composed_identity
    from urllib.parse import urlencode
    data = snapshot["data"]
    dna = composed_identity(snapshot, document_id, revision)
    if verification_url:
        verification_url += '?' + urlencode({'revision':dna['revision'],'dna':dna['hash']})
    return render_pdf(data["kind"], DOCUMENT_TYPES[data["kind"]], compose_agent(data), snapshot["reference"],
        format_date(date.fromisoformat(data["issue_date"])), body_text=snapshot["text"], context=data, preview_only=preview_only, identity=dna, verification_url=verification_url)


@never_cache
@login_required
@require_POST
@require_ops
@creation_allowed
def preview(request):
    from base64 import b64encode
    form = CompositionForm(request.POST, user=request.user)
    if not form.is_valid():
        return JsonResponse({"errors": form.errors}, status=400)
    data = {key: value.isoformat() if isinstance(value, (date, time)) else str(value) if value is not None else ""
            for key, value in form.cleaned_data.items()}
    existing = None
    source = None
    key = request.POST.get("draft_id", "")
    rectifying = key.startswith("rectify:")
    if key:
        try:
            source = get_object_or_404(DocumentRequest, pk=UUID(key.removeprefix("rectify:")), owner=request.user)
        except (ValueError, TypeError):
            return JsonResponse({"error": "Identifiant de document invalide."}, status=400)
        expected = DocumentRequest.Status.APPROVED if rectifying else DocumentRequest.Status.DRAFT
        if (source.status != expected or not can_correct(source) or not authentic(source) or
                request.GET.get('revision', str(source.revision)) != str(source.revision) or
                request.GET.get('correction_version', str(source.correction_version)) != str(source.correction_version)):
            return JsonResponse({"error": "Le dossier a changé. Rouvrez-le depuis le registre."}, status=409)
        if (rectifying or source.rectifies_id) and data['kind'] != source.document_key:
            return JsonResponse({"error": "Le rectificatif doit conserver le modèle du document d’origine."}, status=400)
        if not rectifying:
            existing = source
    identifier = existing.pk if existing else uuid4()
    snapshot = {"version": 1, "id": str(identifier), "owner": request.user.pk, "data": data,
                "reference": f"SPEC-{DOCUMENT_TYPES[data['kind']].prefix}-{identifier.hex[:12].upper()}-{data['issue_date'][:4]}",
                "text": compose_text(data), "base_revision": existing.revision if existing else 0}
    if existing:
        snapshot["reference"] = existing.payload["reference"]
        if not changes_between(existing.payload, snapshot):
            snapshot = existing.payload
    if rectifying and not changes_between(source.payload, snapshot):
        return JsonResponse({"error": "Modifiez les informations du document en conservant son modèle."}, status=400)
    ticket = {**snapshot, "expected_correction": source.correction_version if source else 0,
              "rectifies": str(source.pk) if rectifying else None}
    try:
        pdf = render_composed(snapshot, preview_only=True)
    except ValueError as error:
        return JsonResponse({"error": str(error)}, status=400)
    log_usage(request.user, "preview")
    from .document_identity import composed_identity
    return JsonResponse({"preview": "data:image/png;base64," + b64encode(render_preview(pdf)).decode(),
        "identity":composed_identity(snapshot),
        "text": snapshot["text"], "reference": snapshot["reference"],
        "data": data,
        "ticket": signing.dumps(ticket, salt="sigda-composition", compress=True)})


@never_cache
@login_required
@require_POST
@require_ops
@creation_allowed
def save(request):
    try:
        snapshot = signing.loads(request.POST.get("ticket", ""), salt="sigda-composition", max_age=3600)
        if snapshot["owner"] != request.user.pk:
            raise signing.BadSignature
    except (signing.BadSignature, KeyError, TypeError, ValueError):
        return JsonResponse({"error": "L’aperçu a expiré. Générez-le de nouveau avant d’enregistrer."}, status=400)
    from .workflow import Conflict, finalize_record
    reason = request.POST.get("revision_reason", "").strip()
    if len(reason) > 500 or "\x00" in reason:
        return JsonResponse({"error": "Utilisez au maximum 500 caractères pour le motif de modification."}, status=400)
    issue = request.POST.get('finalize') == '1'
    try:
        with transaction.atomic():
            record, changed = save_snapshot(request.user, snapshot, reason,
                                            snapshot.pop("expected_correction", 0), snapshot.pop("rectifies", None))
            if issue:
                finalize_record(request, record)
    except (Conflict, IntegrityError):
        return JsonResponse({"error": "Le dossier a changé. Rouvrez-le depuis le registre avant de poursuivre."}, status=409)
    except ValueError as error:
        return JsonResponse({"error": str(error)}, status=400)
    if issue:
        request.session['sigda-feedback'] = 'Document finalisé par OPS. Le PDF final est disponible pour impression.'
    elif not changed:
        request.session["sigda-feedback"] = "Aucun changement de contenu. La révision et les demandes en cours sont conservées."
    else:
        request.session["sigda-feedback"] = "Le brouillon est enregistré. OPS peut le finaliser et l’imprimer directement."
    return JsonResponse({"url": reverse("request_detail", args=[record.pk])})


@never_cache
@login_required
@require_safe
def saved_document(request, pk, extension):
    if extension not in {"pdf", "png"}:
        raise Http404
    from .workflow import visible_requests, payload_digest
    record = get_object_or_404(visible_requests(request.user).exclude(payload={}), pk=pk)
    if extension == "pdf" and (record.status != DocumentRequest.Status.APPROVED or not record.issued_pdf):
        return HttpResponseForbidden("Finalisez le document depuis votre espace OPS pour ouvrir son PDF imprimable.")
    from hashlib import sha256
    if payload_digest(record.payload) != record.payload_hash:
        return HttpResponse("L’empreinte du document ne correspond pas à sa révision.", status=409)
    from .document_integrity import base_link
    pdf = bytes(record.issued_pdf) if record.status == DocumentRequest.Status.APPROVED and record.issued_pdf else render_composed(record.payload, preview_only=True,document_id=str(record.pk),revision=record.revision,verification_url=base_link(request,record.pk))
    if record.status == DocumentRequest.Status.APPROVED and sha256(pdf).hexdigest() != record.issued_hash:
        return HttpResponse("L’empreinte du fichier archivé ne correspond pas. La sortie est bloquée.", status=409)
    if extension == "png":
        image = render_preview(pdf)
        if request.method == "GET":
            log_usage(request.user, "preview_saved", record)
        return HttpResponse(image, content_type="image/png")
    DocumentAccess.objects.create(request=record, actor=request.user, action="final_pdf_open", file_hash=record.issued_hash)
    log_usage(request.user, "final_pdf_open", record)
    return HttpResponse(pdf, content_type="application/pdf", headers={
        "Content-Disposition": f'inline; filename="{record.payload["reference"]}.pdf"'})
