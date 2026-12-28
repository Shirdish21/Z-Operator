import { initializeApp, getApps, getApp } from "firebase/app";
import {
  getAuth,
  GoogleAuthProvider,
  browserLocalPersistence,
  setPersistence,
  signInWithPopup,
  signOut,
} from "firebase/auth";
import { getFirestore, doc, getDocFromServer } from "firebase/firestore";
import firebaseConfig from "../../firebase-applet-config.json";
import { registerFirebaseTokenProvider } from "./api.js";

const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);

export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);

// Keep Firebase auth session persisted in local browser storage across refreshes
void setPersistence(auth, browserLocalPersistence).catch(() => {
  // Ignore if persistence is restricted in private/iframe contexts
});

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });

let connectionChecked = false;
export async function testFirestoreConnection() {
  if (connectionChecked || typeof window === "undefined") return;
  connectionChecked = true;
  try {
    await getDocFromServer(doc(db, "test", "connection"));
  } catch (error) {
    if (error instanceof Error && error.message.includes("the client is offline")) {
      console.error("Please check your Firebase configuration.");
    }
    // Permission-denied on the dummy probe doc is expected under strict rules
  }
}

void testFirestoreConnection();

export async function signInWithGoogle() {
  const credential = await signInWithPopup(auth, googleProvider);
  const idToken = await credential.user.getIdToken(true);
  return { firebaseUser: credential.user, idToken };
}

export async function signOutFirebase() {
  if (auth.currentUser) {
    await signOut(auth);
  }
}

export async function getCurrentFirebaseIdToken(forceRefresh = false) {
  if (!auth.currentUser) return null;
  try {
    return await auth.currentUser.getIdToken(forceRefresh);
  } catch {
    return null;
  }
}

registerFirebaseTokenProvider(getCurrentFirebaseIdToken);

export { firebaseConfig };
