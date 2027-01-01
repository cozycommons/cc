import { defineFixture, defineFlow, defineProject, defineScreen, http, json } from '@cozy/canvas';

const guest = [http.get('/api/chefs/health', () => json({ user: null, role: 'public' }))];
const fixture = defineFixture('chefs.guest', { handlers: guest });
const roast = defineScreen('chefs.roast', { title: 'Oven roast', route: '/chefs/roast', states: { planning: { fixture } } });
const sous = defineScreen('chefs.sousvide', { title: 'Sous vide', route: '/chefs/sousvide', states: { steak: { fixture } } });
const frozen = defineScreen('chefs.frozen', { title: 'From frozen', route: '/chefs/frozen', states: { steak: { fixture } } });
const fish = defineScreen('chefs.fish', { title: 'Whole roast fish', route: '/chefs/fish', states: { whole: { fixture } } });
const home = defineScreen('chefs.home', { title: 'Cozy Chefs', route: '/', states: { home: { fixture } } });
const science = defineScreen('chefs.science', { title: 'Science & Sources', route: '/chefs/science', states: { reference: { fixture } } });

export default defineProject('chefs', { title: 'Chefs', flows: [defineFlow('chefs.techniques', {
  title: 'Cooking techniques',
  steps: [
    { id: 'home', screen: home, state: 'home', transitions: [{ to: 'roast', label: 'Oven roast' }, { to: 'sousvide', label: 'Sous vide', kind: 'branch' }, { to: 'frozen', label: 'From frozen', kind: 'branch' }, { to: 'fish', label: 'Whole roast fish', kind: 'branch' }, { to: 'science', label: 'Science & Sources', kind: 'branch' }] },
    { id: 'roast', screen: roast, state: 'planning' },
    { id: 'sousvide', screen: sous, state: 'steak' },
    { id: 'frozen', screen: frozen, state: 'steak' },
    { id: 'fish', screen: fish, state: 'whole' },
    { id: 'science', screen: science, state: 'reference' },
  ],
})] });
