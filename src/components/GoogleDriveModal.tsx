import React from 'react';
import { FolderOpen, LogOut, X } from 'lucide-react';
import type { User } from 'firebase/auth';

interface GoogleDriveModalProps {
  isOpen: boolean;
  onClose: () => void;
  googleUser: User | null;
  hasToken: boolean;
  isSigningIn: boolean;
  isOpeningPicker: boolean;
  error: string | null;
  onSignIn: () => void;
  onOpenPicker: () => void;
  onSignOut: () => void;
}

export const GoogleDriveModal: React.FC<GoogleDriveModalProps> = ({
  isOpen,
  onClose,
  googleUser,
  hasToken,
  isSigningIn,
  isOpeningPicker,
  error,
  onSignIn,
  onOpenPicker,
  onSignOut,
}) => {
  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/85 p-0 sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="gdrive-modal-title"
      onClick={onClose}
    >
      <div
        className="w-full sm:max-w-md border border-[#1f1f1f] bg-[#080808] p-6 pb-safe"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 id="gdrive-modal-title" className="text-base font-semibold text-white">
              Google Drive
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-[#a3a3a3]">
              Select a video with Google Picker. Files stay private and are never made publicly accessible.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Google Drive dialog"
            className="flex min-h-[44px] min-w-[44px] -mr-2 -mt-2 items-center justify-center text-[#a3a3a3] hover:text-white transition-colors"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="mt-6">
          {!hasToken || !googleUser ? (
            <button
              type="button"
              onClick={onSignIn}
              disabled={isSigningIn}
              className="flex min-h-[48px] w-full items-center justify-center gap-3 border border-[#dadce0] bg-white px-4 py-2.5 text-sm font-medium text-[#1f1f1f] hover:bg-[#f1f3f4] transition-colors disabled:opacity-60"
            >
              <svg
                version="1.1"
                xmlns="http://www.w3.org/2000/svg"
                viewBox="0 0 48 48"
                className="h-4 w-4 shrink-0"
                aria-hidden="true"
              >
                <path
                  fill="#EA4335"
                  d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                />
                <path
                  fill="#4285F4"
                  d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                />
                <path
                  fill="#FBBC05"
                  d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                />
                <path
                  fill="#34A853"
                  d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
                />
              </svg>
              <span>{isSigningIn ? 'Connecting...' : 'Sign in with Google'}</span>
            </button>
          ) : (
            <div className="space-y-4">
              <div className="flex items-center justify-between border border-[#1f1f1f] bg-black px-3.5 py-2.5">
                <div className="min-w-0">
                  <p className="truncate text-sm text-white">{googleUser.displayName || 'Google Account'}</p>
                  <p className="truncate text-xs text-[#8a8a8a]">{googleUser.email}</p>
                </div>
                <button
                  type="button"
                  onClick={onSignOut}
                  aria-label="Sign out of Google Drive"
                  className="ml-3 flex min-h-[40px] min-w-[40px] shrink-0 items-center justify-center text-[#8a8a8a] hover:text-white transition-colors"
                >
                  <LogOut className="h-4 w-4" />
                </button>
              </div>

              <button
                type="button"
                onClick={onOpenPicker}
                disabled={isOpeningPicker}
                className="flex min-h-[48px] w-full items-center justify-center gap-2 bg-white px-4 py-2.5 text-sm font-medium text-black hover:bg-[#e5e5e5] transition-colors disabled:opacity-60"
              >
                <FolderOpen className="h-4 w-4" aria-hidden="true" />
                <span>{isOpeningPicker ? 'Opening Google Picker...' : 'Choose Video from Drive'}</span>
              </button>
            </div>
          )}

          {error && (
            <p role="alert" className="mt-4 border border-[#3f1d1d] bg-[#160a0a] px-3.5 py-2.5 text-xs text-[#fca5a5]">
              {error}
            </p>
          )}
        </div>
      </div>
    </div>
  );
};
