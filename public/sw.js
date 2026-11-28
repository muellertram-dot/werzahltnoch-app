// Minimaler Service Worker: macht die Seite installierbar, speichert aber nichts zwischen.
// Alle Anfragen gehen direkt ans Netz, damit die Listen immer aktuell sind.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
