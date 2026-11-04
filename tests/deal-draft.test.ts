import assert from 'node:assert/strict';
import test from 'node:test';
import { createDealDraft } from '../src/lib/deal-draft';

test('deal drafts include the supplied affiliate link and disclosure', () => {
  const draft = createDealDraft('clean', 'Everyday kurta', ['https://example.com/affiliate']);
  assert.match(draft, /Everyday kurta/);
  assert.match(draft, /https:\/\/example.com\/affiliate/);
  assert.match(draft, /#Affiliate/);
});

test('deal drafts include multiple supplied affiliate links', () => {
  const draft = createDealDraft('clean', 'Outfit options', ['https://example.com/one', 'https://example.com/two'], 'roundup');
  assert.match(draft, /1\. https:\/\/example\.com\/one/);
  assert.match(draft, /2\. https:\/\/example\.com\/two/);
});

test('deal drafts apply the selected Tapworthy content mode', () => {
  const draft = createDealDraft('clean', 'Everyday bag', ['https://example.com/bag'], 'gift-idea');
  assert.match(draft, /thoughtful gift idea/i);
});
