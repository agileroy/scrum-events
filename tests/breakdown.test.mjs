import { test } from 'node:test';
import assert from 'node:assert/strict';
import { breakdown, weakestGroup } from '../site/js/game-core.js';

const cards = {
  c1: { id: 'c1', answers: ['daily-timebox'] },
  c2: { id: 'c2', answers: ['review-people', 'retro-people'] },
  c3: { id: 'c3', answers: ['planning-goal'] },
  c4: { id: 'c4', answers: ['trap'] },
  c5: { id: 'c5', answers: ['daily-goal'] },
};
const r = (cardId, verdict) => ({ playerUid: 'solo', cardId, verdict });

test('score par événement : une carte compte pour chacun de ses événements, une seule fois par événement', () => {
  const groups = breakdown({ 0: r('c1', 'right'), 1: r('c2', 'wrong'), 2: r('c3', 'right'), 3: r('c4', 'wrong'), 4: r('c5', 'wrong') }, cards);
  assert.deepEqual(groups.map((g) => [g.id, g.count, g.percent]), [['planning', 1, 100], ['daily', 2, 50], ['review', 1, 0], ['retro', 1, 0], ['trap', 1, 0]]);
  assert.equal(weakestGroup(groups).id, 'review');
});
