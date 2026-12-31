import { initializeApp, getApps } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

export const DRIVE_SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/drive.metadata.readonly',
] as const;

const app = getApps().length > 0 ? getApps()[0] : initializeApp(firebaseConfig);
const auth = getAuth(app);

const provider = new GoogleAuthProvider();
for (const scope of DRIVE_SCOPES) {
  provider.addScope(scope);
}

// Strict in-memory token cache — never written to localStorage or sessionStorage.
let cachedAccessToken: string | null = null;
let isSigningIn = false;

export interface DrivePickedFile {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes?: number;
}

export function initGoogleAuth(
  onAuthSuccess: (user: User, accessToken: string) => void,
  onAuthCleared: () => void
): () => void {
  return onAuthStateChanged(auth, (user) => {
    if (user && cachedAccessToken) {
      onAuthSuccess(user, cachedAccessToken);
      return;
    }
    if (!isSigningIn) {
      cachedAccessToken = null;
      onAuthCleared();
    }
  });
}

export async function signInWithGoogleForDrive(): Promise<{ user: User; accessToken: string }> {
  isSigningIn = true;
  try {
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Could not obtain Google Drive access token.');
    }
    cachedAccessToken = credential.accessToken;
    return { user: result.user, accessToken: cachedAccessToken };
  } finally {
    isSigningIn = false;
  }
}

export function getDriveAccessToken(): string | null {
  return cachedAccessToken;
}

export async function signOutGoogle(): Promise<void> {
  cachedAccessToken = null;
  await auth.signOut();
}

export async function fetchDriveFileMetadata(
  fileId: string,
  accessToken: string
): Promise<DrivePickedFile> {
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (res.status === 401) {
    cachedAccessToken = null;
    throw new Error('AUTH_EXPIRED');
  }
  if (!res.ok) {
    throw new Error(`Could not read Google Drive file metadata (${res.status}).`);
  }
  const data = (await res.json()) as {
    id: string;
    name?: string;
    mimeType?: string;
    size?: string;
  };
  return {
    id: data.id,
    name: data.name || 'Google Drive Video',
    mimeType: data.mimeType || 'video/mp4',
    sizeBytes: data.size ? parseInt(data.size, 10) : undefined,
  };
}

let pickerLoadPromise: Promise<void> | null = null;

function loadGooglePickerApi(): Promise<void> {
  if (pickerLoadPromise) return pickerLoadPromise;
  pickerLoadPromise = new Promise((resolve, reject) => {
    const win = window as unknown as {
      gapi?: { load: (name: string, opts: { callback: () => void; onerror: () => void }) => void };
      google?: { picker?: unknown };
    };
    const onGapiReady = () => {
      if (!win.gapi) {
        reject(new Error('Google API loader unavailable.'));
        return;
      }
      win.gapi.load('picker', {
        callback: () => resolve(),
        onerror: () => reject(new Error('Failed to load Google Picker.')),
      });
    };
    if (win.google?.picker) {
      resolve();
      return;
    }
    if (win.gapi) {
      onGapiReady();
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://apis.google.com/js/api.js';
    script.async = true;
    script.onload = onGapiReady;
    script.onerror = () => {
      pickerLoadPromise = null;
      reject(new Error('Could not load Google Picker script. Check your connection.'));
    };
    document.head.appendChild(script);
  });
  return pickerLoadPromise;
}

export async function openGoogleDriveVideoPicker(accessToken: string): Promise<DrivePickedFile | null> {
  await loadGooglePickerApi();

  return new Promise((resolve, reject) => {
    try {
      const g = (window as unknown as { google: { picker: any } }).google;
      const pickerOrigin =
        window.location.ancestorOrigins && window.location.ancestorOrigins.length > 0
          ? window.location.ancestorOrigins[window.location.ancestorOrigins.length - 1]
          : window.location.origin;

      const view = new g.picker.DocsView(g.picker.ViewId.DOCS_VIDEOS)
        .setIncludeFolders(false)
        .setSelectFolderEnabled(false);

      const picker = new g.picker.PickerBuilder()
        .addView(view)
        .addView(new g.picker.DocsView(g.picker.ViewId.DOCS).setMimeTypes('video/mp4,video/webm,video/quicktime,video/x-matroska'))
        .setOAuthToken(accessToken)
        .setOrigin(pickerOrigin)
        .setCallback((data: any) => {
          if (data.action === g.picker.Action.PICKED && data.docs?.[0]) {
            const doc = data.docs[0];
            resolve({
              id: String(doc.id),
              name: String(doc.name || 'Google Drive Video'),
              mimeType: String(doc.mimeType || 'video/mp4'),
              sizeBytes: typeof doc.sizeBytes === 'number' ? doc.sizeBytes : undefined,
            });
          } else if (data.action === g.picker.Action.CANCEL) {
            resolve(null);
          }
        })
        .build();

      picker.setVisible(true);
    } catch (err) {
      reject(err instanceof Error ? err : new Error('Failed to open Google Drive Picker.'));
    }
  });
}
