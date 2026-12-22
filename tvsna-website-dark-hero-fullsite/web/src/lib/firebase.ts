/*
  Firebase client configuration.

  These values are public identifiers, not secrets — Firebase web apps are
  designed to ship them. Access control is enforced entirely by Firestore
  security rules. Defined once here rather than copy-pasted into every page,
  which is how the old site ended up with the same object in nine files.
*/
import { initializeApp, getApps, type FirebaseApp } from 'firebase/app';
import { getFirestore, connectFirestoreEmulator, type Firestore } from 'firebase/firestore';
import { getAuth, connectAuthEmulator, type Auth } from 'firebase/auth';
import { getFunctions, connectFunctionsEmulator, type Functions } from 'firebase/functions';

/*
  Local development against the Firebase emulators (Auth, Firestore,
  Functions), never the live project. Off unless PUBLIC_USE_EMULATORS=true at
  build time, and the production build never sets it. The emulators then run
  as the demo project "demo-vmsna", which by design cannot reach the cloud.
*/
const USE_EMULATORS = import.meta.env.PUBLIC_USE_EMULATORS === 'true';
const EMULATOR_HOST = '127.0.0.1';
const wired = new Set<string>();

function once(key: string, connect: () => void): void {
  if (!USE_EMULATORS || wired.has(key)) return;
  wired.add(key);
  connect();
}

const config = {
  apiKey: 'AIzaSyBtPNMDkpYpWDumVd5srmQR0RSJF9azdBA',
  authDomain: 'vmsna-e9bd0.firebaseapp.com',
  projectId: USE_EMULATORS ? 'demo-vmsna' : 'vmsna-e9bd0',
  storageBucket: 'vmsna-e9bd0.firebasestorage.app',
  messagingSenderId: '863778654324',
  appId: '1:863778654324:web:0be4038e6383505f86a921',
};

let appCheckStarted = false;

/**
 * App Check, when a reCAPTCHA Enterprise site key is configured at build time.
 *
 * This is what actually protects the two unauthenticated write paths
 * (helpRequests and contactMessages) from automated abuse — security rules can
 * validate the shape of a submission but cannot tell a person from a script.
 *
 * Inert until PUBLIC_RECAPTCHA_SITE_KEY is set, so enabling it is a config
 * change and a console setting rather than a code change. Roll out in monitor
 * mode first: see docs/RUNBOOK-app-check.md.
 */
function startAppCheck(instance: FirebaseApp): void {
  const siteKey = import.meta.env.PUBLIC_RECAPTCHA_SITE_KEY;
  if (!siteKey || appCheckStarted) return;
  appCheckStarted = true;
  import('firebase/app-check')
    .then(({ initializeAppCheck, ReCaptchaEnterpriseProvider }) => {
      initializeAppCheck(instance, {
        provider: new ReCaptchaEnterpriseProvider(siteKey),
        isTokenAutoRefreshEnabled: true,
      });
    })
    .catch((error) => {
      // Never block the page on App Check failing to load.
      console.warn('App Check did not initialise', error);
    });
}

export function app(): FirebaseApp {
  const instance = getApps()[0] ?? initializeApp(config);
  startAppCheck(instance);
  return instance;
}

export function db(): Firestore {
  const instance = getFirestore(app());
  once('firestore', () => connectFirestoreEmulator(instance, EMULATOR_HOST, 8080));
  return instance;
}

/**
 * The rebuilt membership system's own database. Read-only from the browser:
 * every change goes through a membership* Cloud Function.
 */
export function membershipDb(): Firestore {
  const instance = getFirestore(app(), 'membership');
  once('firestore:membership', () => connectFirestoreEmulator(instance, EMULATOR_HOST, 8080));
  return instance;
}

export function auth(): Auth {
  const instance = getAuth(app());
  once('auth', () => connectAuthEmulator(instance, `http://${EMULATOR_HOST}:9099`, { disableWarnings: true }));
  return instance;
}

export function functions(): Functions {
  const instance = getFunctions(app(), 'us-central1');
  once('functions', () => connectFunctionsEmulator(instance, EMULATOR_HOST, 5001));
  return instance;
}
