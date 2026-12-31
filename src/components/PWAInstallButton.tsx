import React from 'react';
import { Download } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';

export const PWAInstallButton: React.FC = () => {
  const { isInstallable, isInstalled, install } = usePWAInstall();
  if (isInstalled || !isInstallable) return null;

  return (
    <button
      type="button"
      onClick={() => install()}
      className="flex min-h-[44px] items-center gap-1.5 border border-[#262626] px-3 text-xs font-medium text-[#d4d4d4] hover:border-white hover:text-white transition-colors whitespace-nowrap shrink-0"
    >
      <Download className="h-3.5 w-3.5" aria-hidden="true" />
      <span>Install</span>
    </button>
  );
};
