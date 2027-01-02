import TapeMark from '../coach/TapeMark.jsx';
import {
  ArcadeIcon, BikesIcon, CanvasIcon, ChefsIcon, ColorfulIcon, CrowdsetIcon, DiceIcon, FantasyIcon,
  FloorPlannerIcon, FridgeIcon, MoveIcon, PingIcon, SmartHomeIcon, SprintIcon, SproutIcon, TripsIcon, VitalIcon, WorkoutIcon,
} from './ProjectIcons.jsx';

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
    name: 'City & trips',
    projects: [
      { name: 'Bikes', href: '/bikes', summary: 'Live Citi Bike availability and wait times.', Icon: BikesIcon },
      { name: 'VITAL', href: 'https://vital.cozycommons.dev', summary: 'Live Brooklyn gym occupancy.', Icon: VitalIcon },
      { name: 'Trips', href: '/trips', summary: 'Shared trip expenses and balances.', Icon: TripsIcon },
      { name: 'Crowdset', href: '/crowdset', summary: 'Shared concert videos.', Icon: CrowdsetIcon },
    ],
  },
  {
    name: 'Home & tools',
    projects: [
      { name: 'Workout', href: 'https://workout.cozycommons.dev', summary: 'Lifting, runs, and exercise history.', Icon: WorkoutIcon },
      { name: 'Move', href: 'https://move.cozycommons.dev', summary: 'Minimalist strength, tendon check-ins, and sprints.', Icon: MoveIcon },
      { name: 'Sprint Start', href: '/sprint', summary: 'Starting gun with a random wait.', Icon: SprintIcon },
      { name: 'Colorful', href: 'https://colorful.cozycommons.dev', summary: 'Film recipes, LUT studio, and camera presets.', Icon: ColorfulIcon },
      { name: 'Chefs', href: 'https://chefs.cozycommons.dev', summary: 'Sous vide, roasts, frozen steaks, and whole fish.', Icon: ChefsIcon },
      { name: 'Floor Planner', href: '/floor-planner', summary: 'Measured room plans you can share.', Icon: FloorPlannerIcon },
      { name: 'Fridge', href: '/fridge', summary: 'Encrypted file storage in Google Drive.', Icon: FridgeIcon },
      { name: 'Smart Home', href: '/smart-home', summary: 'Your apartment at a glance.', Icon: SmartHomeIcon },
      { name: 'Sprout', href: 'https://sprout.cozycommons.dev', summary: 'Cantonese and Mandarin listening practice.', Icon: SproutIcon },
      { name: 'Ping', href: 'https://ping.cozycommons.dev', summary: 'Live counter and Cozy App check.', Icon: PingIcon },
      { name: 'Canvas', href: '/canvas', summary: 'Live interactive screens and flows across Cozy apps.', Icon: CanvasIcon },
    ],
  },
];
