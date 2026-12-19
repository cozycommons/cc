import TapeMark from '../coach/TapeMark.jsx';
import {
  ArcadeIcon, BikesIcon, ChefsIcon, CrowdsetIcon, DiceIcon, FantasyIcon,
  FloorPlannerIcon, FridgeIcon, SproutIcon, TripsIcon, VitalIcon,
} from './ProjectIcons.jsx';

export const APPS_DIRECTORY_URL = 'https://apps.cozycommons.dev';

export const PROJECT_SHELVES = [
  {
    name: 'Play',
    projects: [
      { name: 'Arcade', href: '/arcade', summary: 'Block games and multiplayer lobbies.', Icon: ArcadeIcon },
      { name: 'Dice', href: '/dice', summary: 'Beer die records and stats.', Icon: DiceIcon },
      { name: 'Fantasy', href: '/fantasy', summary: 'Basketball predictions, updated daily.', Icon: FantasyIcon },
      { name: 'Tape', href: '/tape', summary: 'FPS film room and replay study.', Icon: TapeMark },
    ],
  },
  {
    name: 'Out and about',
    projects: [
      { name: 'Bikes', href: '/bikes', summary: 'A Citi Bike or a dock, with the odds.', Icon: BikesIcon },
      { name: 'VITAL', href: 'https://vital.cozycommons.dev', summary: 'How busy the Brooklyn gym is now.', Icon: VitalIcon },
      { name: 'Trips', href: '/trips', summary: 'Shared trips and who owes what.', Icon: TripsIcon },
      { name: 'Crowdset', href: '/crowdset', summary: 'Shared concert videos.', Icon: CrowdsetIcon },
    ],
  },
  {
    name: 'At home',
    projects: [
      { name: 'Chefs', href: '/chefs', summary: 'Sous vide, roasts and reverse sears.', Icon: ChefsIcon },
      { name: 'Floor Planner', href: '/floor-planner', summary: 'Measured room plans you can share.', Icon: FloorPlannerIcon },
      { name: 'Fridge', href: '/fridge', summary: 'Your files, encrypted in your Drive.', Icon: FridgeIcon },
      { name: 'Sprout', href: 'https://sprout.cozycommons.dev', summary: 'Cantonese and Mandarin by ear.', Icon: SproutIcon },
    ],
  },
];
