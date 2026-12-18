from django.db.models import Count, Q
from django.db.models.functions import Coalesce

from .roles import ROLES, role_for
from .workflow import register_entries, catalog_labels, Tracking, Status


def dashboard_data(user):
    role = role_for(user)
    if role not in ROLES:
        return None
    records = register_entries(user)
    counts = records.aggregate(
        total=Count('pk'),
        corrections=Count('pk', filter=Q(correction_pending=True)),
        drafts=Count('pk', filter=Q(status=Status.DRAFT)),
        issued=Count('pk', filter=Q(status=Status.APPROVED)),
        unrouted=Count('pk', filter=Q(tracking_state=Tracking.UNROUTED)),
        ongoing=Count('pk', filter=Q(tracking_state=Tracking.IN_PROGRESS)),
        processed=Count('pk', filter=Q(tracking_state=Tracking.PROCESSED)),
    )
    tracking = [
        ('À orienter', counts['unrouted'], 'unrouted'),
        ('En cours', counts['ongoing'], 'in_progress'),
        ('Traités', counts['processed'], 'processed'),
    ]
    if role == 'OPS':
        cards = [('Mes brouillons', counts['drafts'], ''), ('Mes documents finalisés', counts['issued'], ''), *tracking[1:]]
    elif role == 'COORD':
        cards = [*tracking, ('Brouillons OPS', counts['drafts'], '')]
    elif role == 'AP':
        cards = [tracking[1], tracking[0], tracking[2], ('Documents finalisés', counts['issued'], '')]
    else:
        cards = [('Documents du service', counts['total'], ''), *tracking]
    oldest = (records.exclude(status=Status.REJECTED).exclude(tracking_state=Tracking.PROCESSED)
              .annotate(waiting_since=Coalesce('tracking_updated_at', 'created_at'))
              .order_by('waiting_since', 'pk').first())
    return {
        'oldest': oldest,
        'title': f'Tableau de bord {role}', 'subtitle': ROLES[role]['title'],
        'description': ROLES[role]['description'], 'cards': cards,
        'open_corrections': counts['corrections'],
        'rows': [(record, *catalog_labels(record)) for record in records[:5]],
    }
