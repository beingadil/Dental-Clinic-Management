/**
 * The voice surface and the Rust-to-UI bridge, loaded as one lazy chunk.
 *
 * Both import the voice stack (~200 kB of source before minification) and
 * neither is needed for the first paint. App.tsx keeps them behind this
 * component so the shell chunk does not carry them.
 */
import React from 'react';
import { JarvisProvider } from '../../context/JarvisProvider';
import { VoiceShell } from './VoiceShell';

export const VoiceLayer: React.FC = () => (
  <JarvisProvider>
    <VoiceShell />
  </JarvisProvider>
);

export default VoiceLayer;
