const fs = require('fs');

function resolveFile(path, resolver) {
  let content = fs.readFileSync(path, 'utf8');
  content = resolver(content);
  fs.writeFileSync(path, content);
  console.log('Resolved', path);
}

resolveFile('apps/native/src-tauri/src/lib.rs', c => {
  return c.replace(/<<<<<<< HEAD\r?\n\s*let window = WebviewWindowBuilder::new[\s\S]*?=======\r?\n\s*let builder = WebviewWindowBuilder::new[^\r\n]*\r?\n>>>>>>> main\r?\n/, 
    '            let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))\n')
    .replace(/<<<<<<< HEAD\r?\n\s*if url\.path\(\) == "toggle"[\s\S]*?=======\r?\n([\s\S]*?)>>>>>>> main\r?\n/, '$1');
});

resolveFile('server/actions/registry.js', c => {
  return c.replace(/<<<<<<< HEAD\r?\n([\s\S]*?)=======\r?\n([\s\S]*?)>>>>>>> main\r?\n/, (match, head, main) => {
    return main + '\n' + head.split('case \'signalRgbEffect\':')[0];
  });
});

resolveFile('server/js/custom-select.js', c => {
  return c.replace(/<<<<<<< HEAD\r?\n([\s\S]*?)=======\r?\n[\s\S]*?>>>>>>> main\r?\n/g, '$1');
});

resolveFile('server/components/CustomSelect/CustomSelect.css', c => {
  return c.replace(/<<<<<<< HEAD\r?\n([\s\S]*?)=======\r?\n[\s\S]*?>>>>>>> main\r?\n/g, '$1');
});

resolveFile('server/js/deck-actions.js', c => {
  return c.replace(/<<<<<<< HEAD\r?\n([\s\S]*?)=======\r?\n[\s\S]*?>>>>>>> main\r?\n/g, '$1');
});
resolveFile('server/js/deck-editor.js', c => {
  return c.replace(/<<<<<<< HEAD\r?\n([\s\S]*?)=======\r?\n[\s\S]*?>>>>>>> main\r?\n/g, '$1');
});
resolveFile('server/js/deck-model.js', c => {
  return c.replace(/<<<<<<< HEAD\r?\n([\s\S]*?)=======\r?\n[\s\S]*?>>>>>>> main\r?\n/g, '$1');
});

resolveFile('server/js/dashboard-palette.js', c => {
  return c.replace(/<<<<<<< HEAD\r?\n([\s\S]*?)=======\r?\n([\s\S]*?)>>>>>>> main\r?\n/g, (match, head, main) => {
    if (head.includes('palette_cat_media')) {
      return `    { labelKey: 'palette_cat_media', ids: ['media', 'chat', 'browser', 'slideshow'] },\n    { labelKey: 'palette_cat_system', ids: ['system', 'fans', 'power', 'battery', 'audio', 'mic', 'secondscreen', 'remote', 'smarthome', 'unifi', 'lighting', 'claude'] },\n    { labelKey: 'palette_cat_streaming', ids: ['twitch', 'youtube', 'obs', 'discord', 'spotify', 'youtubemusic', 'streamerbot', 'wavelink', 'deck'] },\n`;
    }
    if (head.includes('youtubemusic:')) {
      return `    spotify: I('<path d="M12 2C6.5 2 2 6.5 2 12c0 5.5 4.5 10 10 10 5.5 0 10-4.5 10-10C22 6.5 17.5 2 12 2Zm4.6 14.4c-.2.3-.6.4-.9.2-2.5-1.5-5.7-1.8-9.4-1-.4.1-.7-.2-.8-.6-.1-.4.2-.7.6-.8 4.1-.9 7.7-.5 10.5 1.2.3.2.4.6.2 1Zm1.3-2.9c-.3.4-.8.5-1.2.2-2.8-1.7-7.1-2.3-10.7-1.2-.5.1-1-.2-1.1-.7-.1-.5.2-1 .7-1.1 4.2-1.2 8.9-.6 12 1.3.4.2.6.7.3 1.1Zm.1-3.1c-3.4-2-9.1-2.2-12.4-1.2-.6.2-1.2-.1-1.4-.7-.2-.6.1-1.2.7-1.4 3.9-1.1 10.3-.9 14.3 1.5.5.3.7 1 .4 1.5-.3.4-1 .6-1.5.3Z"/>'),\n    youtubemusic: I('<circle cx="12" cy="12" r="9"/><path d="M10 8l6 4-6 4z"/>'),\n    fans: I('<circle cx="12" cy="12" r="2"/><path d="M12 10c0-3.5 1.5-6 4-6 1.8 0 2.6 1.6 1.6 3.1C16.5 8.7 14 10 12 10ZM14 12c3.5 0 6 1.5 6 4 0 1.8-1.6 2.6-3.1 1.6C15.3 16.5 14 14 12ZM12 14c0 3.5-1.5 6-4 6-1.8 0-2.6-1.6-1.6-3.1C7.5 15.3 10 14 12 14ZM10 12c-3.5 0-6-1.5-6-4 0-1.8 1.6-2.6 3.1-1.6C8.7 7.5 10 10 10 12Z"/>'),\n    power: I('<path d="M13 2 4 14h6l-1 8 9-12h-6l1-8Z"/>'),\n    battery: I('<rect x="2" y="7" width="17" height="10" rx="2"/><path d="M22 10v4M5.5 10.5v3M9 10.5v3"/>'),\n`;
    }
    return head;
  });
});

resolveFile('server/js/settings.js', c => {
  return c.replace(/<<<<<<< HEAD\r?\n([\s\S]*?)=======\r?\n([\s\S]*?)>>>>>>> main\r?\n/, (match, head, main) => {
    return `const DASHBOARD_WIDGET_IDS = Object.freeze(['media', 'agenda', 'mic', 'audio', 'system', 'notes', 'tasks', 'calendar', 'timer', 'chat', 'deck', 'remote', 'twitch', 'obs', 'youtube', 'discord', 'spotify', 'browser', 'secondscreen', 'weather', 'smarthome', 'streamerbot', 'wavelink', 'lighting', 'notifications', 'stocks', 'football', 'news', 'claude', 'vitals', 'unifi', 'slideshow', 'fans', 'power', 'battery', 'custom', 'digitalclock', 'youtubemusic']);\n`;
  });
});

resolveFile('server/server.js', c => {
  return c.replace(/<<<<<<< HEAD\r?\n([\s\S]*?)=======\r?\n([\s\S]*?)>>>>>>> main\r?\n/g, (match, head, main) => {
    if (head.includes('lockWorkstation')) {
      return head;
    }
    if (head.includes('digitalclock')) {
      return `const DASHBOARD_WIDGET_IDS = Object.freeze(['media', 'agenda', 'mic', 'audio', 'system', 'notes', 'tasks', 'calendar', 'timer', 'chat', 'deck', 'remote', 'twitch', 'obs', 'youtube', 'discord', 'spotify', 'browser', 'secondscreen', 'weather', 'smarthome', 'streamerbot', 'wavelink', 'lighting', 'notifications', 'stocks', 'football', 'news', 'claude', 'vitals', 'unifi', 'slideshow', 'fans', 'power', 'battery', 'custom', 'digitalclock', 'youtubemusic']);\n`;
    }
    return head;
  });
});

resolveFile('server/js/i18n.js', c => {
  return c.replace(/<<<<<<< HEAD\r?\n([\s\S]*?)=======\r?\n([\s\S]*?)>>>>>>> main\r?\n/g, (match, head, main) => {
    return head + main;
  });
});
