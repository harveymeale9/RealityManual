'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('Project Manager composer shrinks after a long draft is cleared', function () {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const start = source.indexOf('function autoresize() {');
  const end = source.indexOf("textInput.addEventListener('input', autoresize)", start);
  assert.ok(start >= 0 && end > start);
  const classes = new Set();
  const textInput = {
    value: 'Long draft '.repeat(500),
    style: {},
    get scrollHeight() { return this.value ? 1000 : 47; },
    classList: { toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); } }
  };
  const resize = vm.runInNewContext(source.slice(start, end) + '\nautoresize', {
    textInput: textInput, window: { innerHeight: 768 }, Math: Math
  });
  resize();
  assert.equal(textInput.style.height, '180px');
  assert.equal(classes.has('long-prompt'), true);
  textInput.value = '';
  resize();
  assert.equal(textInput.style.height, '47px');
  assert.equal(classes.has('long-prompt'), false);
});

test('Project Manager laptop layout caps the side panel and composer', function () {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  assert.match(css, /\.pm-col-activity\s*\{\s*flex:\s*0 0 clamp\(280px, 30%, 440px\)/);
  assert.match(css, /\.pm-queue-section\s*\{\s*flex:\s*0 0 clamp\(112px, 22vh, 190px\)/);
  assert.match(css, /\.pm-textarea\.long-prompt\s*\{\s*resize:\s*vertical;\s*\}/);
});
