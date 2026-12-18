from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction


class Command(BaseCommand):
    help = "Désigne explicitement la coordinatrice autorisée à lire tous les dossiers du service du Dircab."

    def add_arguments(self, parser):
        parser.add_argument("--username", required=True, help="Compte actif sans autre rôle SIGDA, ou ancien compte SECAD.")

    @transaction.atomic
    def handle(self, *args, **options):
        users = get_user_model().objects.select_for_update()
        try:
            user = users.get(username=options["username"])
        except users.model.DoesNotExist:
            raise CommandError("Ce compte n’existe pas.")
        if not user.is_active or user.is_staff or user.is_superuser:
            raise CommandError("Choisissez un compte actif non technique.")
        groups = user.groups.filter(name__startswith="SIGDA_")
        names = set(groups.values_list("name", flat=True))
        if names not in (set(), {"SIGDA_SECAD"}, {"SIGDA_COORD"}):
            raise CommandError("Ce compte cumule des rôles ou possède déjà une autre fonction SIGDA.")
        if "SIGDA_SECAD" in names:
            user.groups.remove(groups.get(name="SIGDA_SECAD"))
        user.groups.add(Group.objects.get_or_create(name="SIGDA_COORD")[0])
        self.stdout.write(self.style.SUCCESS(f"{user.get_username()} peut désormais suivre les dossiers du Dircab."))
