// Betafunktioner: publiceras i appen men slås bara på för administratörer, så att de kan provas på riktigt
// innan de släpps till alla. Ta bort kontrollen (eller isBeta-anropet) när en funktion godkänts.
import { cloudStatus } from './cloud.js';

export const isBeta = () => cloudStatus().user?.app_metadata?.role === 'admin';
