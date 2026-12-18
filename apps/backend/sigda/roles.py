from functools import wraps

from django.core.exceptions import PermissionDenied


from .role_schema import ROLES, SUPERVISORS


def role_for(user):
    if not user.is_authenticated or not user.is_active:
        return None
    names = set(user.groups.values_list("name", flat=True))
    if names & {"SIGDA_SECAD", "SIGDA_MAINTENANCE"}:
        return None
    roles = [role for role in ROLES if f"SIGDA_{role}" in names]
    return roles[0] if len(roles) == 1 else None


def require_ops(view):
    @wraps(view)
    def wrapped(request, *args, **kwargs):
        if role_for(request.user) != "OPS":
            raise PermissionDenied("Cette action appartient au profil OPS.")
        return view(request, *args, **kwargs)
    return wrapped


def is_maintainer(user):
    return bool(user.is_authenticated and user.is_active and user.is_staff and
                user.groups.filter(name='SIGDA_MAINTENANCE').exists() and
                not user.groups.filter(name__in=['SIGDA_' + role for role in (*ROLES, 'SECAD')]).exists())


def workspace_role(request):
    role = role_for(request.user)
    maintainer=is_maintainer(request.user)
    return {"workspace_role": 'MAINTENANCE' if maintainer else role, "role_info": ROLES.get(role),
            "is_ops": role == "OPS", "is_supervisor": role in SUPERVISORS,
            "workflow_roles": ROLES, "is_maintainer": maintainer}
