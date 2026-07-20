import fs from 'fs';

const files = [
  'apps/native/src-tauri/src/lib.rs',
  'server/actions/registry.js',
  'server/components/CustomSelect/CustomSelect.css',
  'server/js/custom-select.js',
  'server/js/dashboard-palette.js',
  'server/js/deck-actions.js',
  'server/js/deck-editor.js',
  'server/js/deck-model.js',
  'server/js/i18n.js',
  'server/server.js'
];

for (const file of files) {
  if (!fs.existsSync(file)) continue;
  let content = fs.readFileSync(file, 'utf8');
  
  // Regex to match git conflict markers and keep the HEAD portion.
  // We want to keep what's between <<<<<<< HEAD and =======
  const regex = /<<<<<<< HEAD\r?\n([\s\S]*?)=======\r?\n[\s\S]*?>>>>>>> [^\r\n]+\r?\n/g;
  
  const newContent = content.replace(regex, '$1');
  
  if (content !== newContent) {
    fs.writeFileSync(file, newContent, 'utf8');
    console.log('Resolved conflicts in ' + file);
  }
}
