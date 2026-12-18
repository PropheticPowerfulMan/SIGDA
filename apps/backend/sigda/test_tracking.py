from importlib import import_module
from types import SimpleNamespace
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
from django.core.management import call_command
from django.core.management.base import CommandError
from django.db import connection
from django.db.migrations.executor import MigrationExecutor
from django.test import Client, TestCase
from django.urls import reverse

from . import test_workflow as workflow_fixture
from .models import DocumentRequest, RequestEvent, RoutingEvent, UsageEvent, ValidationTask
from .roles import role_for


class TrackingTests(TestCase):
    setUp = workflow_fixture.WorkflowTests.setUp
    act = workflow_fixture.WorkflowTests.act

    def track(self, role='COORD', **changes):
        self.client.force_login(self.accounts[role])
        return self.client.post(reverse('request_tracking', args=[self.record.pk]), {
            'revision': 1, 'tracking_version': 0, 'state': 'in_progress', 'document_status': self.record.status,
            'destination': 'Secrétariat du Dircab', 'annotation': '', **changes,
        })

    def test_dashboard_follows_only_outstanding_cases(self):
        self.client.force_login(self.accounts['DIRCAB'])
        self.assertContains(self.client.get(reverse('overview')), 'Dossier en attente de suivi')
        self.assertEqual(self.track(state='processed', annotation='Réponse remise.').status_code, 302)
        self.assertNotContains(self.client.get(reverse('overview')), 'Dossier en attente de suivi')

    def test_supervisors_read_saved_drafts_and_finals_without_assignments(self):
        for role in ('COORD', 'AP', 'DIRCAB'):
            self.client.force_login(self.accounts[role])
            for target in ('overview', 'request_queue'):
                self.assertContains(self.client.get(reverse(target)), self.record.payload['reference'])
            detail = self.client.get(reverse('request_detail', args=[self.record.pk]))
            self.assertContains(detail, 'Enregistrer le suivi')
            self.assertNotContains(detail, 'value="finalize"')
            self.assertNotContains(detail, 'value="approve"')
            self.assertContains(detail, 'Aperçu grand format')
            image = self.client.get(reverse('saved_document', args=[self.record.pk, 'png']))
            self.assertEqual(image['Content-Type'], 'image/png')
            self.assertEqual(self.client.get(reverse('saved_document', args=[self.record.pk, 'pdf'])).status_code, 403)
            self.assertEqual(self.act(role, 'finalize').status_code, 403)
        self.assertEqual(UsageEvent.objects.filter(action='preview_saved').count(), 3)
        self.assertEqual(self.act('OPS', 'finalize').status_code, 302)
        self.record.refresh_from_db()
        for role in ('COORD', 'AP', 'DIRCAB'):
            self.client.force_login(self.accounts[role])
            pdf = self.client.get(reverse('saved_document', args=[self.record.pk, 'pdf']))
            self.assertEqual(pdf.content, bytes(self.record.issued_pdf))

    def test_sensitive_data_is_visible_to_the_owner_but_never_technical_or_other_ops(self):
        self.assertEqual(self.track(annotation='Consigne réservée').status_code, 302)
        self.assertEqual(self.track('OPS', tracking_version=1, annotation='Modification').status_code, 403)
        page = self.client.get(reverse('request_detail', args=[self.record.pk]))
        self.assertContains(page, 'Consigne réservée')
        self.assertNotContains(page, 'Enregistrer le suivi')
        for groups in (['OPS'], ['MAINTENANCE'], ['OPS', 'DIRCAB'], ['MAINTENANCE', 'AP'], ['SECAD'], []):
            user = get_user_model().objects.create_user('outside-' + '-'.join(groups), is_staff=True, is_superuser=not groups)
            for name in groups:
                user.groups.add(Group.objects.get_or_create(name='SIGDA_' + name)[0])
            self.client.force_login(user)
            self.assertEqual(self.client.get(reverse('request_detail', args=[self.record.pk])).status_code, 404)
            self.assertEqual(self.client.get(reverse('saved_document', args=[self.record.pk, 'png'])).status_code, 404)
            self.assertEqual(self.client.post(reverse('request_tracking', args=[self.record.pk])).status_code, 403)
            page = self.client.get(reverse('request_queue'))
            if groups == ['OPS']:
                self.assertNotContains(page, self.record.payload['reference'])
            else:
                self.assertEqual(page.status_code, 403)
        self.assertEqual(self.record.routing_events.count(), 1)

    def test_state_machine_reopening_and_immutability_of_printed_revision(self):
        self.assertEqual(self.track(annotation='Relire le dossier').status_code, 302)
        self.assertEqual(self.act('OPS', 'finalize').status_code, 302)
        self.record.refresh_from_db()
        self.assertEqual(self.record.tracking_state, 'in_progress')
        archive = bytes(self.record.issued_pdf)
        self.assertEqual(self.track('AP', tracking_version=1, document_status='draft', annotation='Obsolète').status_code, 409)
        self.assertEqual(self.track('AP', tracking_version=1, state='processed', annotation='Remis').status_code, 302)
        self.assertEqual(self.track('DIRCAB', tracking_version=2, state='processed', annotation='Copie reçue').status_code, 302)
        self.assertEqual(self.track('COORD', tracking_version=3, annotation='').status_code, 400)
        self.assertEqual(self.track('COORD', tracking_version=3, annotation='Pièce manquante', destination='AP').status_code, 302)
        self.assertEqual(self.track('AP', tracking_version=4, state='processed', annotation='Dossier complété', destination='AP').status_code, 302)
        saved = DocumentRequest.objects.get(pk=self.record.pk)
        self.assertEqual((saved.revision, saved.tracking_version, saved.tracking_state), (1, 5, 'processed'))
        self.assertEqual(saved.updated_at, self.record.updated_at)
        self.assertEqual(saved.payload_hash, self.record.payload_hash)
        self.assertEqual(saved.issued_hash, self.record.issued_hash)
        self.assertEqual(bytes(saved.issued_pdf), archive)
        self.assertEqual(list(saved.routing_events.values_list('version', 'actor_role')), [
            (5, 'AP'), (4, 'COORD'), (3, 'DIRCAB'), (2, 'AP'), (1, 'COORD')])
        self.assertEqual(UsageEvent.objects.filter(document=saved, action='route').count(), 2)
        self.assertEqual(UsageEvent.objects.filter(document=saved, action='process').count(), 3)
        self.client.force_login(self.accounts['OPS'])
        page = self.client.get(reverse('request_detail', args=[saved.pk]))
        for note in ('Dossier complété', 'Copie reçue', 'Relire le dossier', 'Pièce manquante'):
            self.assertContains(page, note)
        self.assertEqual(self.client.get(reverse('saved_document', args=[saved.pk, 'pdf'])).content, archive)

    def test_validated_inputs_stale_saves_and_escaped_annotations(self):
        for values in ({'destination': ' '}, {'destination': 'a' * 201}, {'destination': 'a\nb'},
                       {'state': 'processed', 'annotation': '   '}, {'state': 'approved'},
                       {'annotation': 'a' * 2001}, {'state': 'unrouted'}, {'revision': 'abc'}):
            self.assertEqual(self.track(**values).status_code, 400, values)
        self.assertEqual(self.track('AP', revision=2).status_code, 409)
        self.assertFalse(self.record.routing_events.exists())
        self.assertEqual(self.track('DIRCAB', state='processed', annotation='<script>test</script>').status_code, 302)
        self.assertEqual(self.track('AP', destination='OPS').status_code, 409)
        self.assertEqual(self.record.routing_events.count(), 1)
        page = self.client.get(reverse('request_detail', args=[self.record.pk]))
        self.assertContains(page, '&lt;script&gt;test&lt;/script&gt;')
        self.assertNotContains(page, '<script>test</script>')
        DocumentRequest.objects.filter(pk=self.record.pk).update(revision=2)
        self.assertEqual(self.track(tracking_version=1, annotation='Stale').status_code, 409)
        self.assertEqual(self.record.routing_events.count(), 1)
        self.assertContains(self.client.get(reverse('request_queue')), 'Document modifié depuis')

    def test_search_scope_state_and_pagination_keep_filters(self):
        self.assertEqual(self.track().status_code, 302)
        url = reverse('request_queue')
        for query in ('Secrétariat', 'ops', 'Agent Fictif', 'SPEC-ATS', 'Attestation'):
            response = self.client.get(url, {'q': query, 'state': 'in_progress'})
            self.assertContains(response, self.record.payload['reference'])
        self.assertNotContains(self.client.get(url, {'state': 'processed'}), self.record.payload['reference'])
        self.assertNotContains(self.client.get(url, {'q': 'aucun'}), self.record.payload['reference'])
        DocumentRequest.objects.bulk_create([
            DocumentRequest(owner=self.accounts['OPS'], document_key='attestation-service',
                            agent_key='saisie', payload={'reference': f'Filtre-{i}'}) for i in range(21)
        ])
        response = self.client.get(url, {'state': 'unrouted', 'q': 'Filtre'})
        self.assertContains(response, 'state=unrouted&amp;q=Filtre&amp;page=2')
        self.assertEqual(response.context['page'].paginator.count, 21)

    def test_post_csrf_and_atomic_audit(self):
        self.client.force_login(self.accounts['AP'])
        url = reverse('request_tracking', args=[self.record.pk])
        self.assertEqual(self.client.get(url).status_code, 405)
        client = Client(enforce_csrf_checks=True)
        client.force_login(self.accounts['AP'])
        self.assertEqual(client.post(url, {}).status_code, 403)
        with patch('sigda.workflow.RoutingEvent.objects.create', side_effect=RuntimeError('Audit indisponible')):
            with self.assertRaises(RuntimeError):
                self.track()
        self.record.refresh_from_db()
        self.assertEqual(self.record.tracking_version, 0)
        self.assertFalse(RoutingEvent.objects.exists())

    def test_restoring_unfinished_dossiers_retains_historical_tasks(self):
        self.record.status = 'ap'
        self.record.save(update_fields=['status'])
        self.record.tasks.update(stage='AP', assignee=self.accounts['AP'])
        self.record.tasks.create(stage='SECAD', state='approved', assignee=self.accounts['COORD'],
                                 assigned_by=self.accounts['OPS'], snapshot_hash=self.record.payload_hash)
        apps = MigrationExecutor(connection).loader.project_state([('sigda', '0008_document_revisions')]).apps
        migration = import_module('sigda.migrations.0008_document_revisions')
        migration.restore_unfinished_drafts(apps, SimpleNamespace(connection=connection))
        self.record.refresh_from_db()
        self.assertEqual(self.record.status, 'draft')
        self.assertEqual(self.record.tasks.get(stage='SECAD').state, 'approved')
        self.assertEqual(self.record.tasks.get(stage='AP').state, 'completed')
        self.assertEqual(self.record.tasks.get(state='pending').assignee, self.accounts['OPS'])
        self.assertEqual(self.act('OPS', 'finalize').status_code, 302)

    def test_data_migration_moves_pending_tasks_but_requires_explicit_designation(self):
        legacy = Group.objects.create(name='SIGDA_SECAD')
        eligible = get_user_model().objects.create_user('legacy')
        eligible.groups.add(legacy)
        ambiguous = self.accounts['AP']
        ambiguous.groups.add(legacy)
        pending = self.record.tasks.get()
        pending.stage, pending.assignee = 'SECAD', eligible
        pending.save()
        previous = ValidationTask.objects.create(request=self.record, stage='SECAD', assignee=eligible,
            assigned_by=self.accounts['OPS'], snapshot_hash='x', state='approved')
        note = RequestEvent.objects.create(request=self.record, actor=eligible, actor_role='SECAD', status='submitted')
        apps = MigrationExecutor(connection).loader.project_state([('sigda', '0007_service_tracking')]).apps
        migration = import_module('sigda.migrations.0007_service_tracking')
        migration.migrate_coordination(apps, SimpleNamespace(connection=connection))
        self.assertIsNone(role_for(eligible))
        self.client.force_login(eligible)
        self.assertEqual(self.client.get(reverse('request_detail', args=[self.record.pk])).status_code, 404)
        call_command('designate_coordinator', username=eligible.username)
        self.assertEqual(role_for(eligible), 'COORD')
        self.assertEqual(self.client.get(reverse('request_detail', args=[self.record.pk])).status_code, 200)
        inactive = get_user_model().objects.create_user('inactive', is_active=False)
        staff = get_user_model().objects.create_user('staff', is_staff=True)
        for account in (ambiguous, self.accounts['OPS'], inactive, staff):
            with self.assertRaises(CommandError):
                call_command('designate_coordinator', username=account.username)
        self.assertIsNone(role_for(ambiguous))
        pending.refresh_from_db()
        previous.refresh_from_db()
        note.refresh_from_db()
        self.assertEqual((pending.stage, previous.stage, note.actor_role), ('COORD', 'SECAD', 'SECAD'))
