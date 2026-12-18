from importlib import import_module
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
from django.core import signing
from django.db import connection
from django.db.migrations.executor import MigrationExecutor
from django.test import Client, TestCase
from django.urls import reverse

from . import test_composition as fixture
from .models import CorrectionRequest, DocumentRequest, DocumentRevision, UsageEvent
from .revisions import changes_between
from .workflow import payload_digest


class RevisionTests(TestCase):
    def setUp(self):
        fixture.CompositionTests.setUp(self)
        self.accounts = {}
        for role in ('AP', 'COORD', 'DIRCAB', 'MAINTENANCE'):
            person = get_user_model().objects.create_user('version-' + role.lower(), is_staff=role == 'MAINTENANCE')
            person.groups.add(Group.objects.get_or_create(name='SIGDA_' + role)[0])
            self.accounts[role] = person
        response = self.client.post(reverse('compose_preview'), self.base)
        self.ticket = response.json()['ticket']
        self.assertEqual(self.store(self.ticket).status_code, 200)
        self.record = DocumentRequest.objects.get()
        self.detail = reverse('request_detail', args=[self.record.pk])
        self.correction = reverse('request_correction', args=[self.record.pk])

    def store(self, ticket, **fields):
        return self.client.post(reverse('compose_save'), {'ticket': ticket, **fields})

    def ask(self, role='COORD', **fields):
        self.client.force_login(self.accounts[role])
        return self.client.post(self.correction, {
            'document_status': 'draft', 'revision': 1, 'correction_version': 0,
            'reason': 'Corriger la ville', **fields})

    def preview(self, rectify=False, **fields):
        self.client.force_login(self.owner)
        key = ('rectify:' if rectify else '') + str(self.record.pk)
        return self.client.post(reverse('compose_preview'), {**self.base, 'draft_id': key, **fields})

    def test_initial_and_each_changed_snapshot_are_immutable_and_visible(self):
        first = self.record.revisions.get()
        self.assertEqual(first.snapshot, self.record.payload)
        self.assertEqual(first.author, self.owner)
        self.assertEqual(first.snapshot_hash, payload_digest(first.snapshot))
        self.assertEqual(first.changes, [])
        self.assertEqual(self.ask().status_code, 302)
        self.assertContains(self.client.get(reverse('overview')), '?corrections=1')
        self.assertContains(self.client.get(reverse('request_queue'), {'corrections': '1'}), 'Correction demandée')
        self.client.force_login(self.owner)
        self.assertContains(self.client.get(reverse('compose'), {'draft': self.record.pk}), 'Corriger la ville')
        unchanged = self.preview().json()
        self.assertEqual(unchanged['identity']['revision'], 1)
        self.assertEqual(self.store(unchanged['ticket'], revision_reason='Rien').status_code, 200)
        self.assertEqual(self.record.revisions.count(), 1)
        self.assertIsNone(self.record.corrections.get().resolved_revision_id)
        changed = self.preview(place='Goma').json()['ticket']
        self.assertEqual(self.store(changed, revision_reason='x' * 501).status_code, 400)
        self.assertEqual(self.store(changed, revision_reason='Ville corrigée').status_code, 200)
        self.assertEqual(self.store(changed).status_code, 200)
        self.record.refresh_from_db()
        self.assertEqual(self.record.revisions.count(), 2)
        second = self.record.revisions.get(revision=2)
        self.assertEqual(second.snapshot_hash, self.record.payload_hash)
        self.assertEqual(second.reason, 'Ville corrigée')
        diff = next(item for item in second.changes if item['field'] == 'place')
        self.assertEqual((diff['before'], diff['after']), ('Kinshasa', 'Goma'))
        self.assertEqual(self.record.corrections.get().resolved_revision, second)
        self.assertEqual(UsageEvent.objects.filter(action='resolve_correction').count(), 1)
        self.assertFalse(self.record.routing_events.exists())
        self.assertEqual(self.client.get(reverse('overview')).context['dashboard']['open_corrections'], 0)
        for role in ('AP', 'COORD', 'DIRCAB'):
            self.client.force_login(self.accounts[role])
            page = self.client.get(self.detail)
            self.assertContains(page, 'Ville corrigée')
            self.assertContains(page, 'Avant · Kinshasa')
            self.assertContains(page, 'Après · Goma')
            self.assertContains(page, 'Modification enregistrée par composer-owner')
            self.assertNotContains(page, 'Corriger ou compléter')
        first.reason = 'Falsification'
        for operation in (first.save, first.delete, self.record.revisions.all().delete,
                          lambda: DocumentRevision.objects.filter(pk=first.pk).update(reason='x')):
            with self.assertRaises(ValueError):
                operation()
        self.assertEqual(self.record.revisions.count(), 2)

    def test_request_guards_duplicates_csrf_and_late_changes(self):
        stale = self.preview(place='Boma').json()['ticket']
        self.assertEqual(self.client.post(self.correction).status_code, 403)
        self.assertEqual(self.ask(reason=' ').status_code, 400)
        self.assertEqual(self.ask(reason='x'*2001).status_code, 400)
        self.assertEqual(self.ask(revision=2).status_code, 409)
        self.assertEqual(self.ask(document_status='approved').status_code, 409)
        self.assertEqual(self.ask(reason='<b>Injection</b>').status_code, 302)
        self.assertContains(self.client.get(self.detail), '&lt;b&gt;Injection&lt;/b&gt;')
        self.assertEqual(self.ask('AP').status_code, 409)
        self.assertEqual(self.ask('DIRCAB', correction_version=1).status_code, 409)
        self.assertEqual(self.record.corrections.count(), 1)
        client = Client(enforce_csrf_checks=True)
        client.force_login(self.accounts['AP'])
        self.assertEqual(client.post(self.correction).status_code, 403)
        self.client.force_login(self.owner)
        self.assertEqual(self.store(stale).status_code, 409)
        self.assertEqual(self.client.post(reverse('compose_preview') + '?revision=1&correction_version=0',
            {**self.base, 'draft_id': self.record.pk, 'place': 'Goma'}).status_code, 409)
        self.assertEqual(self.record.revisions.count(), 1)
        self.assertFalse(self.record.corrections.get().resolved_revision_id)
        for user in (self.other, self.accounts['MAINTENANCE']):
            self.client.force_login(user)
            self.assertEqual(self.client.get(self.detail).status_code, 404)
            self.assertEqual(self.client.post(self.correction).status_code, 403)
        for role in ('AP', 'COORD', 'DIRCAB'):
            self.client.force_login(self.accounts[role])
            self.assertEqual(self.store(stale).status_code, 403)
            self.assertEqual(self.client.get(reverse('compose'), {'draft': self.record.pk}).status_code, 403)

    def test_failed_archive_or_finalization_rolls_back_content_and_resolution(self):
        self.assertEqual(self.ask().status_code, 302)
        ticket = self.preview(place='Goma').json()['ticket']
        with patch('sigda.revisions.DocumentRevision.objects.create', side_effect=ValueError('Archive indisponible')):
            self.assertEqual(self.store(ticket).status_code, 400)
        with patch('sigda.composition.render_composed', side_effect=ValueError('PDF indisponible')):
            self.assertEqual(self.store(ticket, finalize='1').status_code, 400)
        self.record.refresh_from_db()
        self.assertEqual(self.record.revision, 1)
        self.assertFalse(self.record.corrections.get().resolved_revision_id)
        self.assertEqual(self.record.tasks.get().revision, 1)
        self.assertEqual(self.record.revisions.count(), 1)
        self.assertEqual(self.store(ticket, finalize='1').status_code, 200)
        self.record.refresh_from_db()
        self.assertEqual(self.record.status, 'approved')
        self.assertEqual(self.record.corrections.get().resolved_revision.revision, 2)

    def test_new_linked_draft_preserves_original_archive_and_rejects_duplicate(self):
        self.assertEqual(self.store(self.ticket, finalize='1').status_code, 200)
        self.record.refresh_from_db()
        pdf = bytes(self.record.issued_pdf)
        self.assertEqual(self.ask('DIRCAB', document_status='approved').status_code, 302)
        self.assertEqual(self.preview(rectify=True).status_code, 400)
        self.assertContains(self.client.get(reverse('compose'), {'rectify': self.record.pk}), 'rectify:' + str(self.record.pk))
        changed = self.preview(rectify=True, place='Matadi').json()['ticket']
        concurrent = self.preview(rectify=True, place='Mbuji-Mayi').json()['ticket']
        self.client.force_login(self.other)
        self.assertEqual(self.store(changed).status_code, 400)
        self.client.force_login(self.owner)
        self.assertEqual(self.store(changed).status_code, 200)
        self.assertEqual(self.store(concurrent).status_code, 409)
        self.record.refresh_from_db()
        child = self.record.rectification
        self.assertEqual(child.status, 'draft')
        self.assertNotEqual(child.payload['reference'], self.record.payload['reference'])
        archive = child.revisions.get()
        self.assertIn('Rectificatif', archive.reason)
        self.assertTrue(any(item['after'] == 'Matadi' for item in archive.changes))
        self.assertEqual(self.record.corrections.get().resolved_revision, archive)
        self.assertEqual(self.record.revisions.count(), 1)
        self.assertEqual(bytes(self.record.issued_pdf), pdf)
        self.assertEqual(self.client.get(reverse('saved_document', args=[self.record.pk, 'pdf'])).content, pdf)
        self.assertContains(self.client.get(self.detail), 'Ouvrir le rectificatif')
        self.assertContains(self.client.get(reverse('request_detail', args=[child.pk])), 'Voir le document d’origine')
        self.assertEqual(self.ask('AP', document_status='approved', correction_version=2).status_code, 409)

    def test_migration_recovers_just_available_snapshot_with_explicit_gaps(self):
        historic = DocumentRequest.objects.create(pk=uuid4(), owner=self.owner, document_key=self.record.document_key,
            revision=4, payload=self.record.payload, payload_hash=self.record.payload_hash)
        damaged = DocumentRequest.objects.create(owner=self.owner, document_key=self.record.document_key,
            revision=2, payload=self.record.payload, payload_hash='bad')
        apps = MigrationExecutor(connection).loader.project_state([('sigda', '0008_document_revisions')]).apps
        migration = import_module('sigda.migrations.0008_document_revisions')
        migration.recover_current_versions(apps, SimpleNamespace(connection=connection))
        version = historic.revisions.get()
        self.assertEqual(version.revision, 4)
        self.assertTrue(version.recovered)
        self.assertIsNone(version.saved_at)
        self.assertFalse(damaged.revisions.exists())
        self.assertContains(self.client.get(reverse('request_detail', args=[historic.pk])), 'Révisions indisponibles · 3')

    def test_hidden_agent_does_not_resolve_service_or_item_correction(self):
        models = [
            {'kind': 'note-service', 'subject': 'Dépôt', 'instructions': 'Classer le dossier.'},
            {'kind': 'bordereau-transmission', 'item': 'Dossier', 'quantity': '1'},
        ]
        for model in models:
            with self.subTest(kind=model['kind']):
                self.client.force_login(self.owner)
                data = {**self.base, **model, 'recipient': 'Archives'}
                first = self.client.post(reverse('compose_preview'), data).json()
                self.assertNotIn('agent_id', first['data'])
                self.assertEqual(self.store(first['ticket']).status_code, 200)
                record = DocumentRequest.objects.get(document_key=model['kind'])
                old = {**record.payload, 'data': {**record.payload['data'], 'agent_id': str(self.agent.pk)}}
                self.assertEqual(changes_between(old, record.payload), [])
                self.correction = reverse('request_correction', args=[record.pk])
                self.assertEqual(self.ask().status_code, 302)
                self.client.force_login(self.owner)
                unchanged = self.client.post(reverse('compose_preview'), {
                    **data, 'draft_id': record.pk, 'agent_id': uuid4()}).json()
                self.assertEqual(unchanged['identity']['revision'], 1)
                self.assertEqual(self.store(unchanged['ticket']).status_code, 200)
                self.assertEqual(record.revisions.count(), 1)
                self.assertIsNone(record.corrections.get().resolved_revision_id)

    def test_missing_archive_data_displays_warning_without_exposing_damaged_text(self):
        for revision, broken in enumerate(({'text': 'Texte altéré'}, {'data': 'invalide'}, ['invalide']), start=2):
            DocumentRevision.objects.create(request=self.record, author=self.owner, revision=revision,
                snapshot=broken, snapshot_hash='x' if revision == 2 else payload_digest(broken), reason='Import')
        DocumentRequest.objects.filter(pk=self.record.pk).update(revision=5)
        self.client.force_login(self.accounts['DIRCAB'])
        page = self.client.get(self.detail)
        self.assertContains(page, 'L’empreinte de cette version ne correspond pas', count=3)
        self.assertNotContains(page, 'Texte altéré')
        self.assertContains(page, self.record.payload['data']['registration'])

    def test_linked_rectification_model_stays_fixed_through_subsequent_edits(self):
        self.assertNotContains(self.client.get(reverse('compose'), {'draft': self.record.pk}), 'data-fixed-model=')
        self.assertEqual(self.store(self.ticket, finalize='1').status_code, 200)
        marker = 'data-fixed-model="attestation-service"'
        self.assertContains(self.client.get(reverse('compose'), {'rectify': self.record.pk}), marker)
        ticket = self.preview(rectify=True, place='Goma').json()['ticket']
        self.assertEqual(self.store(ticket).status_code, 200)
        linked = DocumentRequest.objects.get(rectifies=self.record)
        self.assertContains(self.client.get(reverse('compose'), {'draft': linked.pk}), marker)
        switched = self.client.post(reverse('compose_preview'), {
            **self.base, 'draft_id': linked.pk, 'kind': 'attestation-nuit', 'schedule': '20h à 6h'})
        self.assertEqual(switched.status_code, 400)
        self.assertIn('modèle', switched.json()['error'])
        # A ticket previously issued before the model lock must fail at save time as well.
        obsolete = {**linked.payload, 'base_revision': 1, 'data': {**linked.payload['data'], 'kind': 'attestation-nuit'}}
        response = self.store(signing.dumps(obsolete, salt='sigda-composition'))
        self.assertEqual(response.status_code, 400)
        self.assertIn('modèle', response.json()['error'])
        valid = self.client.post(reverse('compose_preview'), {**self.base, 'draft_id': linked.pk, 'place': 'Matadi'})
        self.assertEqual(self.store(valid.json()['ticket']).status_code, 200)
        linked.refresh_from_db()
        self.assertEqual(linked.revision, 2)
        self.assertEqual(linked.document_key, 'attestation-service')
