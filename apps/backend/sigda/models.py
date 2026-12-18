from uuid import uuid4

from django.conf import settings
from django.db import models


class DocumentRequest(models.Model):
    class Status(models.TextChoices):
        DRAFT = "draft", "Brouillon"
        SUBMITTED = "submitted", "Contrôle de la coordinatrice"
        AP = "ap", "Visa AP"
        DIRCAB = "dircab", "Validation DIRCAB"
        APPROVED = "approved", "Finalisé"
        REJECTED = "rejected", "Refusé"

    class TrackingState(models.TextChoices):
        UNROUTED = "unrouted", "À orienter"
        IN_PROGRESS = "in_progress", "En cours"
        PROCESSED = "processed", "Traité"

    id = models.UUIDField(primary_key=True, default=uuid4, editable=False)
    owner = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT)
    agent_key = models.SlugField(max_length=64)
    document_key = models.SlugField(max_length=64)
    payload = models.JSONField(default=dict, blank=True)
    revision = models.PositiveIntegerField(default=1)
    cycle = models.PositiveIntegerField(default=0)
    payload_hash = models.CharField(max_length=64, blank=True)
    issued_pdf = models.BinaryField(default=bytes, blank=True)
    issued_hash = models.CharField(max_length=64, blank=True)
    issued_at = models.DateTimeField(null=True, blank=True)
    status = models.CharField(max_length=16, choices=Status.choices, default=Status.DRAFT)
    tracking_state = models.CharField(max_length=16, choices=TrackingState.choices, default=TrackingState.UNROUTED, db_index=True)
    tracking_version = models.PositiveIntegerField(default=0)
    correction_version = models.PositiveIntegerField(default=0)
    rectifies = models.OneToOneField("self", related_name="rectification", on_delete=models.PROTECT,
                                    null=True, blank=True)
    destination = models.CharField(max_length=200, blank=True)
    tracking_updated_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-updated_at", "id"]
        permissions = [("review_documentrequest", "Peut décider d’une demande documentaire")]


class RevisionQuerySet(models.QuerySet):
    def update(self, **kwargs):
        raise ValueError("Une révision archivée ne peut pas être modifiée.")

    def delete(self):
        raise ValueError("Une révision archivée ne peut pas être supprimée.")

    def bulk_create(self, objs, *args, **kwargs):
        if kwargs.get("update_conflicts"):
            raise ValueError("Une révision archivée ne peut pas être remplacée.")
        return super().bulk_create(objs, *args, **kwargs)


class DocumentRevision(models.Model):
    """Append-only snapshots. Only a legacy recovery can lack a reliable timestamp."""
    request = models.ForeignKey(DocumentRequest, related_name="revisions", on_delete=models.PROTECT)
    revision = models.PositiveIntegerField()
    author = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, null=True)
    saved_at = models.DateTimeField(null=True)
    reason = models.CharField(max_length=500)
    snapshot = models.JSONField()
    snapshot_hash = models.CharField(max_length=64)
    changes = models.JSONField(default=list)
    recovered = models.BooleanField(default=False)

    objects = RevisionQuerySet.as_manager()

    class Meta:
        ordering = ["-revision"]
        constraints = [models.UniqueConstraint(fields=["request", "revision"], name="unique_document_revision")]

    def save(self, *args, **kwargs):
        if not self._state.adding:
            raise ValueError("Une révision archivée ne peut pas être modifiée.")
        kwargs["force_insert"] = True
        return super().save(*args, **kwargs)

    def delete(self, *args, **kwargs):
        raise ValueError("Une révision archivée ne peut pas être supprimée.")


class CorrectionRequest(models.Model):
    request = models.ForeignKey(DocumentRequest, related_name="corrections", on_delete=models.PROTECT)
    version = models.PositiveIntegerField()
    revision = models.PositiveIntegerField()
    requested_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT)
    requester_role = models.CharField(max_length=12)
    reason = models.CharField(max_length=2000)
    created_at = models.DateTimeField(auto_now_add=True)
    resolved_revision = models.ForeignKey(DocumentRevision, on_delete=models.PROTECT, null=True, blank=True)

    class Meta:
        ordering = ["-version"]
        constraints = [
            models.UniqueConstraint(fields=["request", "version"], name="unique_document_correction"),
            models.UniqueConstraint(fields=["request"], condition=models.Q(resolved_revision__isnull=True),
                                    name="one_pending_document_correction"),
        ]


class RoutingEvent(models.Model):
    """An immutable case note referencing the revision seen by the supervisor."""
    request = models.ForeignKey(DocumentRequest, related_name="routing_events", on_delete=models.PROTECT)
    version = models.PositiveIntegerField()
    revision = models.PositiveIntegerField()
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT)
    actor_role = models.CharField(max_length=12)
    state = models.CharField(max_length=16, choices=DocumentRequest.TrackingState.choices)
    destination = models.CharField(max_length=200)
    annotation = models.CharField(max_length=2000, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-version"]
        constraints = [models.UniqueConstraint(fields=["request", "version"], name="unique_document_tracking_version")]


class RequestEvent(models.Model):
    id = models.BigAutoField(primary_key=True)
    request = models.ForeignKey(DocumentRequest, related_name="events", on_delete=models.PROTECT)
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT)
    status = models.CharField(max_length=16, choices=DocumentRequest.Status.choices)
    note = models.CharField(max_length=500, blank=True)
    actor_role = models.CharField(max_length=12, blank=True)
    event_type = models.CharField(max_length=24, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["created_at", "id"]


class AgentRecord(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid4, editable=False)
    owner = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT)
    name = models.CharField(max_length=100)
    registration = models.CharField(max_length=40)
    service = models.CharField(max_length=100)
    job = models.CharField(max_length=100)
    grade = models.CharField(max_length=100)

    class Meta:
        ordering = ["name"]
        constraints = [models.UniqueConstraint(fields=["owner", "registration"], name="agent_registration_per_owner")]


class ValidationTask(models.Model):
    class State(models.TextChoices):
        PENDING = "pending", "À traiter"
        APPROVED = "approved", "Validée"
        RETURNED = "returned", "Retournée en correction"
        COMPLETED = "completed", "Terminée"
        REJECTED = "rejected", "Refusée"

    request = models.ForeignKey(DocumentRequest, related_name="tasks", on_delete=models.PROTECT)
    stage = models.CharField(max_length=12)
    assignee = models.ForeignKey(settings.AUTH_USER_MODEL, related_name="validation_tasks", on_delete=models.PROTECT)
    assigned_by = models.ForeignKey(settings.AUTH_USER_MODEL, related_name="assigned_validation_tasks", on_delete=models.PROTECT)
    cycle = models.PositiveIntegerField(default=0)
    revision = models.PositiveIntegerField(default=1)
    snapshot_hash = models.CharField(max_length=64)
    state = models.CharField(max_length=12, choices=State.choices, default=State.PENDING)
    note = models.CharField(max_length=500, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    due_at = models.DateTimeField(null=True, blank=True)
    completed_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        ordering = ["created_at", "pk"]
        constraints = [models.UniqueConstraint(fields=["request"], condition=models.Q(state="pending"), name="one_pending_validation_task")]


class DocumentAccess(models.Model):
    request = models.ForeignKey(DocumentRequest, related_name="accesses", on_delete=models.PROTECT)
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT)
    action = models.CharField(max_length=24)
    file_hash = models.CharField(max_length=64)
    created_at = models.DateTimeField(auto_now_add=True)


class UsageEvent(models.Model):
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT)
    actor_role = models.CharField(max_length=12, blank=True)
    action = models.CharField(max_length=32)
    document = models.ForeignKey(DocumentRequest, null=True, blank=True, on_delete=models.PROTECT)
    created_at = models.DateTimeField(auto_now_add=True)


class LoginAttemptBucket(models.Model):
    key = models.CharField(primary_key=True, max_length=64)
    attempts = models.PositiveIntegerField(default=0)
    started_at = models.DateTimeField()


class ServiceValidity(models.Model):
    id = models.PositiveSmallIntegerField(primary_key=True, default=1, editable=False)
    starts_on = models.DateField()
    expires_on = models.DateField()
    updated_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT)
    updated_at = models.DateTimeField(auto_now=True)


class SupportTicket(models.Model):
    CATEGORIES = [('agent_add', 'Ajout d’un agent'), ('agent_update', 'Correction d’un dossier agent'),
                  ('app_update', 'Mise à jour de l’application'), ('renewal', 'Renouvellement annuel'), ('assistance', 'Assistance'), ('complaint', 'Réclamation')]
    STATES = [('open', 'À traiter'), ('processing', 'En cours'), ('resolved', 'Traitée')]
    id = models.UUIDField(primary_key=True, default=uuid4, editable=False)
    owner = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT)
    category = models.CharField(max_length=24, choices=CATEGORIES)
    details = models.CharField(max_length=2000)
    state = models.CharField(max_length=16, choices=STATES, default='open')
    response = models.CharField(max_length=1000, blank=True)
    handled_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, related_name='handled_support_tickets', on_delete=models.PROTECT)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ['-created_at']


class MaintenanceEvent(models.Model):
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT)
    action = models.CharField(max_length=32)
    details = models.JSONField(default=dict)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ['-created_at', '-pk']
