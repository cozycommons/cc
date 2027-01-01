// The self-hosted home server (docs/cozy-sous-vide.md) builds this site without accounts.
export const accountsHere = import.meta.env.VITE_SUPABASE_ANON_KEY !== 'selfhost';
