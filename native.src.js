// Native (Android) plugins. Bundled by build-www.js into the store app only; the website never loads this.
// It registers each plugin and puts it where the app looks for it: window.Capacitor.Plugins.<Name>.
import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';
import { Camera } from '@capacitor/camera';
import { Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { StatusBar } from '@capacitor/status-bar';
import { Purchases } from '@revenuecat/purchases-capacitor';

if (Capacitor.isNativePlatform()) {
  const root = window.Capacitor || Capacitor;
  root.Plugins = Object.assign(root.Plugins || {}, { App, Camera, Filesystem, Share, StatusBar, Purchases });
}
