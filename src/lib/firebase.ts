import { initializeApp, type FirebaseOptions } from 'firebase/app'
import {
  browserSessionPersistence,
  connectAuthEmulator,
  indexedDBLocalPersistence,
  initializeAuth,
  inMemoryPersistence,
} from 'firebase/auth'
import { connectDatabaseEmulator, forceWebSockets, getDatabase, goOffline } from 'firebase/database'
import { connectFirestoreEmulator, getFirestore } from 'firebase/firestore'
import { setDataContext } from '../data/context'

/** Development only: `VITE_USE_EMULATORS=1` talks to the local emulators (`npm run emulators`). */
export const usingEmulators = import.meta.env.VITE_USE_EMULATORS === '1'

// `firebase emulators:start` loads database.rules.json into the `demo-shareloom-default-rtdb` namespace.
const config: FirebaseOptions = usingEmulators
  ? {
      apiKey: 'demo-key',
      appId: 'demo',
      projectId: 'demo-shareloom',
      databaseURL: 'https://demo-shareloom-default-rtdb.firebaseio.com',
    }
  : {
      apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
      authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
      projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
      appId: import.meta.env.VITE_FIREBASE_APP_ID,
      messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
      storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
      databaseURL: import.meta.env.VITE_FIREBASE_DATABASE_URL,
    }

/** False until the VITE_FIREBASE_* values are present (see .env.example). */
export const isFirebaseConfigured = Boolean(config.apiKey && config.appId && config.databaseURL)

if (!isFirebaseConfigured) {
  console.warn('Firebase is not configured: copy .env.example to .env.local and fill it in.')
}

export const app = initializeApp(isFirebaseConfigured ? config : { apiKey: 'missing', projectId: 'missing' })
// No popup resolver: popups don't work in the webview, Google sign-in runs in the core. The in-memory
// fallback lets the module load where there is neither IndexedDB nor sessionStorage (node tests).
export const auth = initializeAuth(app, {
  persistence: [indexedDBLocalPersistence, browserSessionPersistence, inMemoryPersistence],
})
auth.useDeviceLanguage()
export const db = getFirestore(app)
// WebSockets only. The SDK's long-polling fallback loads <script> tags from the database host, which
// the CSP blocks, and it picks that fallback for good once any WebSocket closed before it was healthy
// (`firebase:previous_websocket_failure` in localStorage): RTDB then never connects again.
forceWebSockets()
export const rtdb = getDatabase(app)

if (usingEmulators) {
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true })
  connectFirestoreEmulator(db, '127.0.0.1', 8080)
  connectDatabaseEmulator(rtdb, '127.0.0.1', 9000)
}
// Only after the emulator switch: connectDatabaseEmulator throws once the instance has started.
// Offline until something retains it (`retainRealtime`).
goOffline(rtdb)
setDataContext({ db, rtdb })
