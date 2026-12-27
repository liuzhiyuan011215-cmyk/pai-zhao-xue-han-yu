import {test} from 'node:test';
import assert from 'node:assert/strict';
import {scheduleAllGrades, scheduleWord} from '../server/src/fsrs.ts';

const now = Date.parse('2026-12-27T20:30:00+09:00');
const fresh = {stability: 0, difficulty: 0, lapses: 0, stage: 0, reviewCount: 0, lastReviewedAt: null};
test('previews agree with scheduling, including short relearning', () => {
  const choices = scheduleAllGrades(fresh, now);
  assert.deepEqual(Object.values(choices).map(c => c.label), ['10分钟', '1天', '3天', '16天']);
  const forgotten = {...choices.forgot, reviewCount: 1, lastReviewedAt: new Date(now)};
  const next = now + 600000;
  assert.equal(choices.forgot.nextReviewAt, next);
  assert.equal(scheduleWord(forgotten, 'known', next).intervalDays, 1);
  for (const grade of Object.keys(choices)) {
    assert.deepEqual(scheduleWord(forgotten, grade, next), scheduleAllGrades(forgotten, next)[grade]);
  }
});
test('stage-zero legacy words with history are not new', () => {
  const legacy = {...fresh, reviewCount: 9, lastReviewedAt: new Date(now - 600000)};
  assert.equal(scheduleWord(legacy, 'forgot', now).lapses, 1);
});
test('post-lapse cap includes short-term learning', () => {
  const card = {...fresh, stability: 1, difficulty: 5, reviewCount: 2, lastReviewedAt: new Date(now - 30 * 86400000)};
  assert.equal(scheduleWord(card, 'forgot', now).stability, 0.710);
});
test('one study day elapsed despite a 23 hour gap', () => {
  const card = {...fresh, stability: 3.173, difficulty: 5.282, reviewCount: 1, lastReviewedAt: new Date(now - 23 * 3600000)};
  assert.equal(scheduleWord(card, 'known', now).intervalDays, 6);
});
