from os import environ

from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
from django.core.management import call_command
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction

from sigda.roles import ROLES, role_for


class Command(BaseCommand):
    help = "Prépare les quatre profils fictifs du service du Dircab."

    @transaction.atomic
    def handle(self, *args, **options):
        password = environ.get("SIGDA_DEMO_PASSWORD")
        if not password:
            raise CommandError("Définissez SIGDA_DEMO_PASSWORD pour créer les comptes de démonstration.")
        users = get_user_model()
        for role in ROLES:
            group, _ = Group.objects.get_or_create(name="SIGDA_" + role)
            account, created = users.objects.get_or_create(username=role.lower())
            if created:
                account.set_password(password)
                account.save(update_fields=["password"])
                account.groups.add(group)
            elif role_for(account) != role:
                raise CommandError(f"Le compte {account.username} existe avec une autre fonction. Vérifiez ses accès.")
            if role == "OPS":
                call_command("seed_demo_agents", username=account.username)
        self.stdout.write(self.style.SUCCESS("Comptes fictifs ops, coord, ap et dircab disponibles."))
