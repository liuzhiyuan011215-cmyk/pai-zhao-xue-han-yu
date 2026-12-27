import test from 'node:test';
import assert from 'node:assert/strict';
import {sentenceTokens, sliceToPunctuation, speechChunks, targetTokens} from '../client/src/learning.ts';

test('a comma can end the spoken range even without a following space', () => {
  const tokens = sentenceTokens('컵을 들고,물을 마셔요.');
  assert.deepEqual(sliceToPunctuation(tokens, 0), {endIndex:1, text:'컵을 들고,'});
  assert.equal(sliceToPunctuation(tokens, 2).text, '물을 마셔요.');
  assert.equal(sliceToPunctuation(sentenceTokens('“커피를 마셔요!” 그리고'), 0).text, '“커피를 마셔요!”');
});
test('readable 300-character examples keep all text across TTS calls', () => {
  const original = '가'.repeat(135) + ', ' + '나'.repeat(163);
  const chunks = speechChunks(original);
  assert.equal(chunks.length, 2);
  assert.equal(chunks.join(' '), original);
  assert(speechChunks('나'.repeat(300)).every(part => part.length <= 200));
});
test('Korean particles and adjacent compound words', () => {
  assert.deepEqual([...targetTokens(['컵으로', '컵에서', '컵라면'], '컵')], [0,1]);
  assert.deepEqual([...targetTokens(['휴대폰', '케이스를', '휴대폰'], '휴대폰 케이스')], [0,1]);
});
test('copula chunks highlight the head noun without matching unrelated compounds', () => {
  assert.deepEqual([...targetTokens(sentenceTokens('이건 쇼핑백이에요.'), '쇼핑백')], [1]);
  assert.deepEqual([...targetTokens(sentenceTokens('휴대폰 케이스예요.'), '휴대폰 케이스')], [0,1]);
  assert.deepEqual([...targetTokens(sentenceTokens('컵라면입니다. 컵입니다.'), '컵')], [1]);
});

test('price, time and decimals keep internal punctuation during point reading and splitting', () => {
  for (const part of ['가격이 1,500원이에요.', '오늘 12:30에 봐요.', '물 1.5리터,']) {
    assert.equal(sliceToPunctuation(sentenceTokens(part + '다음'), 0).text, part);
  }
  const text = '가'.repeat(197) + ' 1,500원에 샀어요.';
  assert.equal(speechChunks(text)[1], '1,500원에 샀어요.');
});

test('English highlights whole words and phrases including case and common plural forms', () => {
  const words = sentenceTokens('A Shopping bag, two shopping bags, and a shoppingbag.');
  assert.deepEqual([...targetTokens(words,'shopping bag','en')],[1,2,4,5]);
  assert.deepEqual([...targetTokens(sentenceTokens("The cup’s lid fits both cups, not cupboards."),'cup','en')],[1,5]);
  assert.deepEqual([...targetTokens(sentenceTokens('Boxes of fresh berries.'),'box','en')],[0]);
  assert.deepEqual([...targetTokens(sentenceTokens('Boxes of fresh berries.'),'berry','en')],[3]);
  assert.deepEqual([...targetTokens(sentenceTokens('Ice, cream and sugar.'),'ice cream','en')],[]);
  assert.equal(sliceToPunctuation(words,1).text,'Shopping bag,');
});
