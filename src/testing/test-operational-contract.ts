import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CLONING_EVIDENCE_BOUNDARIES, OPERATIONAL_GUIDANCE } from '../types/operational-contract.js';

test('guidance enforces pure stateless hardware bridge without obsolete modes', () => {
  assert.match(OPERATIONAL_GUIDANCE, /pure stateless sensory-motor hardware bridge/);
  assert.match(OPERATIONAL_GUIDANCE, /without operational modes/);
  assert.match(OPERATIONAL_GUIDANCE, /Every interaction proceeds against verified live device state/);
  assert.match(OPERATIONAL_GUIDANCE, /not a global tool lock/);
  assert.match(OPERATIONAL_GUIDANCE, /does not enforce external editor permissions/);
  assert.match(OPERATIONAL_GUIDANCE, /Source matches do not verify runtime behavior/);
  assert.match(OPERATIONAL_GUIDANCE, /requires separate explicit user approval/);
  assert.match(OPERATIONAL_GUIDANCE, /do not independently verify the intended outcome/);
  assert.match(OPERATIONAL_GUIDANCE, /Terminal Read Economy/);
  assert.match(OPERATIONAL_GUIDANCE, /outside the delivered window/);
});

test('cloning evidence boundaries preserve non-certification invariant', () => {
  assert.equal(CLONING_EVIDENCE_BOUNDARIES.motion.evidenceKind, 'PIXEL_CHANGE_PROFILE_WITH_INFERRED_PRESETS');
  assert.equal(CLONING_EVIDENCE_BOUNDARIES.motion.visualBehavioralParity, 'NOT_VERIFIED');
  assert.equal(CLONING_EVIDENCE_BOUNDARIES.motion.originalAnimationParameters, 'NOT_RECOVERED');
});