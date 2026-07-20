const fs = require('fs');
let c = fs.readFileSync('server/actions/registry.js', 'utf8');
c = c.replace(/<<<<<<< ours\r?\n([\s\S]*?)=======\r?\n([\s\S]*?)>>>>>>> theirs\r?\n/, (match, ours, theirs) => {
    return theirs + '\n' + ours.split('case \'signalRgbEffect\':')[0];
});
fs.writeFileSync('server/actions/registry.js', c);
console.log('Fixed registry');
