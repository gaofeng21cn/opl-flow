from __future__ import annotations
import ast
import copy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

from scripts import opl_execution as execution
from scripts.fleet import fleet_execution
from tests.test_opl_fleet import fleet, patch_fleet

ROOT = Path(__file__).resolve().parents[1]


def handoff():
    return {'schema': 'opl_worker_handoff.v1', 'attempt_id': 'attempt-1', 'objective_id': 'opl-1',
            'owner_id': 'thread-1', 'scope': 'Validate the prepared source change',
            'input_refs': ['git:example/project@abc'], 'checkpoint_refs': [],
            'expected_result': 'Validation evidence or a concrete blocker'}


class ExecutionBoundaryTests(unittest.TestCase):
    def test_native_worker_cli_needs_neither_ledger_nor_fleet(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'handoff.json'; path.write_text(json.dumps(handoff()))
            run = subprocess.run([sys.executable, str(ROOT/'scripts/opl_workflow.py'), 'worker', 'handoff', '--handoff-json', str(path)], capture_output=True, text=True)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(json.loads(run.stdout)['binding'], execution.handoff_binding(handoff()))

    def test_result_rejects_wrong_attempt_and_unfinished_completion(self):
        item = handoff()
        result = {'schema': 'opl_worker_result.v1', 'binding': execution.handoff_binding(item),
                  'outcome': 'completed', 'artifact_refs': ['git:example/project@def'],
                  'checkpoint_refs': [], 'remaining': [], 'next_action': 'Owner verifies task acceptance'}
        self.assertEqual(execution.validate_result(result, item), result)
        wrong = copy.deepcopy(result); wrong['binding']['attempt_id'] = 'attempt-2'
        with self.assertRaisesRegex(execution.ExecutionError, 'match'):
            execution.validate_result(wrong, item)
        result['remaining'] = ['still running']
        with self.assertRaisesRegex(execution.ExecutionError, 'remaining'):
            execution.validate_result(result, item)

    def test_fleet_translation_checks_real_carrier_guards(self):
        workspace = {'schema': 'opl_fleet_workspace_readback.v1', 'profile_id': 'p', 'node_ids': ['n'],
                     'state': 'CURRENT', 'claim_ready': True, 'fresh_fetch': True, 'fresh_github': False}
        translated = fleet_execution.workspace_evidence(workspace, node_id='n')
        with self.assertRaisesRegex(execution.ExecutionError, 'claim-ready'):
            execution.workspace_evidence(translated, profile_id='p', node_id='n')
        node = {'schema': 'codex_fleet_doctor.v1', 'node_id': 'n', 'admission_ready': True,
                'ready_for_dispatch': False, 'receipt_state': 'CURRENT', 'control_current': True,
                'lease': {'owner_task': 'other'}}
        self.assertFalse(fleet_execution.node_evidence(node, objective_id='opl-1')['ready'])

    def test_local_dispatch_binds_handoff_and_rejects_wrong_objective(self):
        for local_adapter in ('local-codex', 'local-antigravity'):
            args = fleet.parse_args(['dispatch', 'acquire', '--adapter', local_adapter, '--owner-task', 'opl-1', '--handoff-json', json.dumps(handoff())])
            request = fleet.dispatch_request(args)
            self.assertEqual(request['worker_binding'], execution.handoff_binding(handoff()))
            args_node = fleet.parse_args(['dispatch', 'acquire', '--adapter', local_adapter, '--node-id', 'node-1', '--owner-task', 'opl-1', '--handoff-json', json.dumps(handoff())])
            with self.assertRaisesRegex(fleet.FleetError, 'does not accept a Fleet node'):
                fleet.dispatch_request(args_node)
        args = fleet.parse_args(['dispatch', 'acquire', '--adapter', 'local-codex', '--owner-task', 'opl-1', '--handoff-json', json.dumps(handoff())])
        args.owner_task = 'different'
        with self.assertRaisesRegex(fleet.FleetError, 'does not match'):
            fleet.dispatch_request(args)

    def test_ssh_execute_rejects_changed_handoff_before_transport(self):
        binding = execution.handoff_binding(handoff())
        # Existing lease validation remains responsible for identity and admission.
        lease = {'lease_id':'lease-1', 'node_id':'n', 'generation':1, 'nonce':'n',
                 'owner_task':'opl-1', 'owner_thread':None, 'owner_run':None,
                 'role':None, 'dispatch_adapter':'ssh-session', 'worker_binding':binding,
                 'admission':{'requirements':[], 'min_memory_gb':0, 'gpu_api':'any', 'min_gpu_memory_gb':0, 'gpu_model':None}}
        altered = handoff(); altered['scope'] = 'Different work'
        args = fleet.parse_args(['dispatch','execute','lease-1','--owner-task','opl-1','--argv-json','["true"]','--handoff-json',json.dumps(altered)])
        with patch_fleet('controller_guard'), patch_fleet('dispatch_lease',return_value=lease), patch_fleet('verify_lease_record',return_value={}), patch_fleet('execute_ssh_session') as transport:
            with self.assertRaisesRegex(fleet.FleetError,'handoff does not match'):
                fleet.fleet_dispatch_execute(args)
        transport.assert_not_called()

    def test_owner_cli_translates_existing_fleet_receipts(self):
        from scripts import opl_workflow as workflow
        from tests.test_task_owner_sovereignty import TaskOwnerMigrationTests
        fixture = TaskOwnerMigrationTests()
        issue, migration_id, _ = fixture.prepared()
        workspace = {'schema':'opl_fleet_workspace_readback.v1','profile_id':'target-profile',
                     'node_ids':['target-node'],'observed_at':'2026-11-02T00:00:00Z',
                     'state':'CURRENT','claim_ready':True,'fresh_fetch':True,'fresh_github':True,
                     'profile_fingerprint':'1'*64,'environment_fingerprint':'2'*64,'repository_fingerprint':'3'*64}
        node = {'schema':'codex_fleet_doctor.v1','node_id':'target-node','checked_at':'2026-11-02T00:00:00Z',
                'ready_for_dispatch':True,'admission_ready':True,'receipt_state':'CURRENT',
                'control_current':True,'current_control_commit':'c'*40,'lease':None}
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for name, value in [('workspace',workspace),('node',node)]:
                (root/f'{name}.json').write_text(json.dumps(value))
            args = workflow.parser().parse_args(['ledger','owner','preflight','opl-1','--migration-id',migration_id,
                       '--workspace-readback-json',str(root/'workspace.json'),'--node-readback-json',str(root/'node.json')])
            def save(root, bd, previous, metadata):
                return {**previous, 'metadata':metadata}
            with mock.patch.object(workflow,'dolt_pull'), mock.patch.object(workflow,'bead_issue',return_value=issue), mock.patch.object(workflow,'apply_bead_metadata',side_effect=save):
                result = workflow.owner_migration_command(root,'bd',args)
        self.assertEqual(result['migration']['state'],'target_preflighted')

    def test_handoff_binding_survives_lease_roundtrip_without_context(self):
        from tests.test_opl_fleet import admission, TEST_CONTROL_COMMIT
        binding = execution.handoff_binding(handoff())
        with tempfile.TemporaryDirectory() as temp:
            lease = fleet.acquire_lease_record(node_id='n',owner_task='opl-1',owner_thread=None,owner_run=None,
                    role=None,workload_class='background',priority=300,preemptible=False,phase='interruptible',
                    ttl_seconds=600,control_revision=TEST_CONTROL_COMMIT,admission=admission(fleet.utc_now()),
                    worker_binding=binding,state_root=Path(temp))
            stored = fleet.read_lease_store(state_root=Path(temp))['leases']['n']
        self.assertEqual(stored['worker_binding'],binding)
        self.assertNotIn('scope',json.dumps(stored))
        self.assertNotIn('input_refs',json.dumps(stored))

    def test_ledger_and_owner_core_do_not_import_fleet(self):
        for filename in ('opl_ledger.py','opl_task_owner.py','opl_execution.py','opl_supervisor.py','opl_events.py','opl_bridge_common.py','opl_codex_bridge.py','opl_antigravity_bridge.py','opl_dsh_bridge.py','opl_session_discovery.py','opl_service.py','opl_app_contribution.py'):
            tree = ast.parse((ROOT/'scripts'/filename).read_text())
            imports = [node.module or '' for node in ast.walk(tree) if isinstance(node,ast.ImportFrom)]
            self.assertFalse(any('fleet' in name for name in imports), filename)

    def test_additive_handoff_envelope_and_resumability_validation(self):
        rich = handoff()
        rich['objective_revision'] = 3
        rich['write_set'] = ['scripts/opl_execution.py', 'tests/test_execution_boundaries.py']
        rich['envelope'] = {
            'allowed_write_paths': ['scripts', 'tests'],
            'allowed_tools': ['python3', 'unittest'],
            'allow_network': False,
            'allow_destructive': False,
            'max_duration_seconds': 600,
            'max_tokens': 50000,
            'max_cost_usd': 1.5,
            'credential_refs': ['cred:github/opl-bot'],
        }
        rich['resumability'] = {
            'checkpointable': True,
            'heartbeat_interval_seconds': 30,
            'max_stale_seconds': 180,
            'interruptible_phase': 'interruptible',
            'resume_command_ref': 'opl-flow:resume/attempt-1',
        }
        self.assertEqual(execution.validate_handoff(rich), rich)
        # Binding stays sanitized and excludes scope/input_refs/envelope/resumability
        binding = execution.handoff_binding(rich)
        self.assertEqual(set(binding), {'attempt_id', 'objective_id', 'owner_id', 'handoff_sha256'})

        # Minimal 8-field handoff remains strictly backwards compatible
        self.assertEqual(execution.validate_handoff(handoff()), handoff())

    def test_pre_execution_envelope_enforcement_and_secret_rejection(self):
        rich = handoff()
        rich['write_set'] = ['docs/secret-leak.md']
        rich['envelope'] = {
            'allowed_write_paths': ['scripts'],
            'allowed_tools': ['python3'],
            'allow_network': False,
            'allow_destructive': False,
            'max_duration_seconds': 300,
            'max_tokens': 1000,
            'max_cost_usd': 0.25,
            'credential_refs': ['cred:linear/bot'],
        }
        with self.assertRaisesRegex(execution.ExecutionError, 'allowed_write_paths'):
            execution.enforce_pre_execution_envelope(rich)

        rich['write_set'] = ['scripts/foo.py']
        with self.assertRaisesRegex(execution.ExecutionError, 'max_duration_seconds'):
            execution.enforce_pre_execution_envelope(rich, ttl_seconds=900)
        with self.assertRaisesRegex(execution.ExecutionError, 'allowed_tools'):
            execution.enforce_pre_execution_envelope(rich, requested_tools=['curl'])
        with self.assertRaisesRegex(execution.ExecutionError, 'network'):
            execution.enforce_pre_execution_envelope(rich, requires_network=True)
        with self.assertRaisesRegex(execution.ExecutionError, 'destructive'):
            execution.enforce_pre_execution_envelope(rich, destructive=True)

        summary = execution.enforce_pre_execution_envelope(rich, ttl_seconds=200, requested_tools=['python3'])
        self.assertTrue(summary['enforced'])
        self.assertEqual(summary['credential_ref_count'], 1)

        bad_cred = handoff()
        bad_cred['envelope'] = {'credential_refs': ['ghp_supersecret123456']}
        with self.assertRaisesRegex(execution.ExecutionError, 'secret'):
            execution.validate_handoff(bad_cred)

        bad_path = handoff()
        bad_path['write_set'] = ['../escape.py']
        with self.assertRaisesRegex(execution.ExecutionError, 'traverse'):
            execution.validate_handoff(bad_path)

    def test_budget_evaluation_and_sanitize_check(self):
        rich = handoff()
        rich['envelope'] = {'max_duration_seconds': 100, 'max_tokens': 500, 'max_cost_usd': 0.5}
        result = {
            'schema': 'opl_worker_result.v1',
            'binding': execution.handoff_binding(rich),
            'outcome': 'completed',
            'artifact_refs': ['git:example/project@def'],
            'checkpoint_refs': [],
            'remaining': [],
            'next_action': 'Verify',
            'budget_usage': {'elapsed_seconds': 120, 'tokens_used': 600, 'estimated_cost_usd': 0.2},
            'checkpoint_digests': {'git:example/project@def': 'a' * 64},
        }
        self.assertEqual(execution.validate_result(result, rich), result)
        eval_res = execution.evaluate_budget_usage(rich, result)
        self.assertFalse(eval_res['within_budget'])
        self.assertEqual(len(eval_res['violations']), 2)

        # Normal IDs like task-1 / disk-check must pass sanitize_check
        execution.sanitize_check({'objective_id': 'task-1', 'check': 'disk-ok'})
        with self.assertRaisesRegex(execution.ExecutionError, 'forbidden privacy'):
            execution.sanitize_check({'nested': {'prompt': 'raw user text'}})
        with self.assertRaisesRegex(execution.ExecutionError, 'secret'):
            execution.sanitize_check({'note': 'token=sk-1234567890abcdef'})

    def test_forward_compatible_extra_fields_accepted_across_execution_and_bridge_models(self):
        from scripts import opl_bridge_common as bridge_common

        rich = handoff()
        rich['future_handoff_field'] = {'v': 2}
        rich['envelope'] = {'max_tokens': 1000, 'future_envelope_hint': 'ignored'}
        rich['resumability'] = {'checkpointable': True, 'future_resume_hint': 42}
        self.assertEqual(execution.validate_handoff(rich), rich)

        bad_handoff = handoff()
        bad_handoff['envelope'] = {'max_tokens': '1000'}
        with self.assertRaises(execution.ExecutionError):
            execution.validate_handoff(bad_handoff)

        result = {
            'schema': 'opl_worker_result.v1',
            'binding': {**execution.handoff_binding(rich), 'future_binding_field': 1},
            'outcome': 'completed',
            'artifact_refs': ['git:example/project@def'],
            'checkpoint_refs': [],
            'remaining': [],
            'next_action': 'Verify',
            'budget_usage': {'tokens_used': 50, 'future_metric': 123},
            'future_result_field': 'ok',
        }
        self.assertEqual(execution.validate_result(result, rich), result)

        control_receipt = {
            'schema': 'opl_control_turn_receipt.v1',
            'root_objective_id': 'opl-1',
            'status': 'completed',
            'actions_taken': ['done'],
            'dispatched_attempts': [],
            'needs_human_action': False,
            'summary': 'All done',
            'next_step': 'None',
            'future_control_note': 'ignored',
        }
        self.assertEqual(bridge_common.validate_control_receipt(control_receipt), control_receipt)
        with self.assertRaises(bridge_common.BridgeError):
            bridge_common.validate_control_receipt({**control_receipt, 'needs_human_action': 'false'})
