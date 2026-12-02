'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8');

const appSource = read('public', 'app.js');
const serverSource = read('server.js');
const engineSource = read('src', 'engine.js');
const htmlSource = read('public', 'index.html');
const stylesSource = read('public', 'styles.css');

function assertIncludes(text, fragment, label) {
  assert.ok(text.includes(fragment), `${label}: missing ${JSON.stringify(fragment)}`);
}

function assertExcludes(text, fragment, label) {
  assert.ok(!text.includes(fragment), `${label}: unexpected ${JSON.stringify(fragment)}`);
}

// The pencil sits next to the path on the card and opens the editor.
assertIncludes(htmlSource, '<symbol id="icon-pencil"', 'pencil sprite');
assertIncludes(appSource, 'class="icon-button card-path-edit"', 'card pencil button');
assertIncludes(
  appSource,
  "card.querySelector('.card-path-edit').addEventListener('click', (event) => {",
  'pencil click binding'
);
assertIncludes(appSource, 'openPathEditor(project.id);', 'pencil opens the path editor');
assertIncludes(appSource, "card.querySelector('.card-path-text')", 'card path text selector');
assertExcludes(appSource, "card.querySelector('.card-title span')", 'card path must not select the path row');

// The modal shows the path in an editable field and the folder list below it.
assertIncludes(htmlSource, 'id="path-editor-modal"', 'path editor dialog');
assertIncludes(htmlSource, 'id="path-editor-input"', 'path text field');
assertIncludes(htmlSource, 'id="path-editor-list"', 'path folder list');
assertIncludes(htmlSource, 'id="path-editor-save"', 'path save button');
const modalAt = htmlSource.indexOf('id="path-editor-modal"');
const mainEnd = htmlSource.indexOf('</main>');
assert.ok(modalAt > mainEnd, 'path editor dialog must sit outside the hidden Add view');
assertIncludes(appSource, 'requestAnimationFrame(() => {', 'view switch re-measures task expansion');
assertIncludes(appSource, '      syncAllTaskExpansion();', 'view switch calls syncAllTaskExpansion');
assertIncludes(htmlSource, 'id="path-editor-cancel"', 'path cancel button');
assertIncludes(appSource, "requestFolderListing(relative)", 'folder listing helper');
assertIncludes(appSource, "/api/folders\${query}", 'folder listing request');
assertIncludes(appSource, "pathEditorRow('..'", 'up row in the path list');
assertIncludes(appSource, "void loadPathEditor(next);", 'row click goes into the folder');
assertIncludes(appSource, "body: JSON.stringify({ path: value })", 'save sends the path patch');

// Typing searches 1.5s after the last keystroke.
assertIncludes(appSource, 'const PATH_SEARCH_DELAY_MS = 1500;', 'search delay constant');
assertIncludes(appSource, "dom.pathEditorInput?.addEventListener('input', queuePathEditorSearch);", 'input wiring');
assertIncludes(appSource, '}, PATH_SEARCH_DELAY_MS);', 'debounced search timer');
assertIncludes(
  appSource,
  'void loadPathEditor(dom.pathEditorInput.value, { keepInput: true });',
  'debounced search keeps the typed text'
);

// Styles for the pencil and the rows.
assertIncludes(stylesSource, '.card-path-row', 'card path row styles');
assertIncludes(stylesSource, '.card-path-edit', 'card pencil styles');
assertIncludes(stylesSource, '.path-editor-row', 'path editor row styles');

// The server accepts a path patch and refuses a busy or duplicate path.
assertIncludes(serverSource, 'if (body.path !== undefined) {', 'server path patch');
assertIncludes(serverSource, 'patch.path = resolved;', 'server path assignment');
assertIncludes(
  serverSource,
  'Stop the project before changing its path',
  'server refuses a running project'
);
assertIncludes(serverSource, 'Path already used by ${clash.name}', 'server refuses a duplicate path');
assertIncludes(serverSource, 'const current = findProject(req.params.id);', 'server reads the live project');

// The engine re-watches the new directory when the path changes.
const updateStart = engineSource.indexOf('function updateProject(id, patch) {');
assert.notEqual(updateStart, -1, 'engine.updateProject not found');
const updateEnd = engineSource.indexOf('function getPlan(id) {', updateStart);
assert.notEqual(updateEnd, -1, 'engine.updateProject end not found');
const updateBody = engineSource.slice(updateStart, updateEnd);
assertIncludes(updateBody, 'if (previous.path !== project.path) {', 'engine path change branch');
assertIncludes(updateBody, 'stop(id);', 'engine stops the project on a path change');
assertIncludes(updateBody, 'watchers.delete(id);', 'engine drops the old watcher');
assertIncludes(updateBody, 'watchProject(project);', 'engine watches the new directory');

// The pure path helpers behave as the modal needs them to.
const helperStart = appSource.indexOf('function pathToRootRelative(root, value) {');
assert.notEqual(helperStart, -1, 'pathToRootRelative not found');
const helperEnd = appSource.indexOf('function setPathEditorStatus(', helperStart);
assert.notEqual(helperEnd, -1, 'path helper block end not found');
const helperSource = appSource.slice(helperStart, helperEnd);
const helpers = new Function(
  `${helperSource}; return { pathToRootRelative, rootRelativeToPath, pathEditorBaseName, pathEditorParentRelative };`
)();

assert.equal(helpers.pathToRootRelative('/a/b', '/a/b/c'), 'c', 'relative path under the root');
assert.equal(helpers.pathToRootRelative('/a/b', '/a/b'), '', 'the root itself is the empty path');
assert.equal(helpers.pathToRootRelative('/a/b', '/x/y'), null, 'a path outside the root is rejected');
assert.equal(helpers.rootRelativeToPath('/a/b', 'c/d'), '/a/b/c/d', 'absolute path from a relative one');
assert.equal(helpers.rootRelativeToPath('/a/b', ''), '/a/b', 'the empty relative path is the root');
assert.equal(helpers.pathEditorBaseName('/a/b/led'), 'led', 'basename of a typed path');
assert.equal(helpers.pathEditorParentRelative('a/b'), 'a', 'parent of a nested relative path');
assert.equal(helpers.pathEditorParentRelative('b'), '', 'parent of a top level folder is the root');

console.log('project path editor tests passed');
