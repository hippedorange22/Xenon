const fs = require('fs');

function resolveFile(path) {
  let content = fs.readFileSync(path, 'utf8');
  content = content.replace(/<<<<<<< ours\r?\n([\s\S]*?)=======\r?\n[\s\S]*?>>>>>>> theirs\r?\n/g, '$1');
  fs.writeFileSync(path, content);
  console.log('Resolved', path);
}

['server/js/deck-actions.js', 'server/js/deck-editor.js', 'server/js/deck-model.js', 'server/js/custom-select.js', 'server/components/CustomSelect/CustomSelect.css'].forEach(resolveFile);
