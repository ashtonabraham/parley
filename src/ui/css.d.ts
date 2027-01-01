// The build bundles stylesheets; this tells TypeScript they can be imported.
declare module '*.css';
declare module '*.wav' { const bytes: Uint8Array<ArrayBuffer>; export default bytes; } // The build puts the sound itself in the code.
