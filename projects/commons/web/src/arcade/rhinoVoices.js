import Rail from './Rail-run.mp3';
import Vesper from './Vesper-run.mp3';
import Bram from './bram-run.mp3';
import Lyra from './lyra-run.mp3';
import Neri from './neri-run.mp3';
import Lark from './lark-run.mp3';
import Tavi from './tavi-run.mp3';

// Each speaker has a mono audio sprite. Offsets and lengths are in seconds.
import BramRoad from './Bram-rush-run.mp3';
import LyraRoad from './Lyra-rush-run.mp3';
export const cast = { Rail, Vesper, BramRoad, LyraRoad, Bram, Lyra, Neri, Lark, Tavi };
export const cues = {
  Rail: { whistle: [0, 5.3] },
  Vesper: {
    'Oh, you poor things! Are you hurt? Here, let me help you up.': [0, 4.82],
    "Come inside my house. You'll be safe here.": [4.86, 3.07],
    'Would you check on the soup for me?': [8, 2.48],
    'In you go! Ha ha ha!': [10.49, 3.5],
  },
  BramRoad: {
    'Hang on!': [0, 1.48],
    'Jump!': [2.3, 1.63],
    'Whoa, that was close!': [4.6, 2],
    'Low sign! I’ll melt it!': [6.9, 2.1],
  },
  LyraRoad: {
    'Here we go!': [0, 1.48],
    'Up and over!': [2.3, 1.63],
    'That was close!': [4.6, 2],
    'Bram, melt that sign!': [6.9, 2.1],
    'Moonbridge!': [9.2, 1.9],
  },
  Bram: {
    'I carried a calf across the flooded river. By the time I turned back, my herd was gone.': [0.0, 7.1277],
    'I can warm the ice without burning the paper. Which way?': [7.3777, 4.7207],
    'We’ll follow the light. Stay safe.': [12.3484, 2.9947],
    'The river leads home! Does the ferry still run?': [15.5932, 3.9483],
    'I hear the old orchard bell across the water. How can we help?': [19.7915, 5.3928],
    'One more lantern, Lyra. We’ll walk the last stretch together.': [25.4343, 4.3355],
    'Together, all the way to the door.': [30.0198, 3.2782],
    'We followed a trail of lanterns and woke up here. Do you know a way out?': [33.548, 6.4542],
    'Lyra, stay close. We’re getting out together.': [40.2522, 3.0993],
    'Nooo!': [43.6015, 1.5215],
  },
  Lyra: {
    'We’re looking for the orchard by the old bell. Can you point us home?': [0.0, 5.681],
    'We’ll follow the light. Stay safe.': [5.931, 2.9928],
    'I followed a falling star over the ridge and lost the path. Is the orchard on your map?': [
      9.1738, 7.1266,
    ],
    'I can light the beacon if you show me the seal.': [16.5504, 4.7187],
    'I’ll guide you over the logs, Bram. You clear the landing.': [21.5191, 4.7203],
    'I can smell the apple blossoms! Is the bell just past those dunes?': [26.4893, 5.3941],
    'We followed a trail of lanterns and woke up here. Do you know a way out?': [32.1335, 6.449],
    'The gate! Neri, let us out!': [38.8325, 2.8282],
    'Nooo!': [41.9107, 1.5177],
  },
  Neri: {
    'Are you two lost? I’m Neri. I mend the carts that bring apples down from the valley.': [0.0, 6.7367],
    'Cross the logs and bear right. My cart wheel is behind the first wall. Its lantern will show you the canyon. Bram, charge through the bricks to free my wheel.':
      [6.9867, 11.2586],
    'The first lantern glows! Its light points to Tavi in Red Canyon.': [18.4953, 5.0057],
    'Bram, Lyra… stay right there.': [23.751, 2.4604],
    'Both animals secured. Take them to the zoo.': [26.4615, 3.6626],
  },
  Lark: {
    'You found Snow Pass! I’m Lark. I light the way for the ferry at dusk.': [0.0, 6.0663],
    'Brake early on the ice. The violet seal is the third wall. Lyra, cast your spell on the violet seal.': [
      6.3163, 9.5248,
    ],
    'Three lights! The orchard is just beyond the snowy crossing.': [16.0912, 4.7196],
    'We work for the zoo. Those lanterns were bait.': [21.0608, 3.2853],
    'Thank you for the apples! Follow the last lantern inside.': [24.5961, 4.8643],
  },
  Tavi: {
    'Neri sent you! Come rest in the shade. I used to draw maps for the orchard growers.': [0.0, 6.7396],
    'Keep left across the sand. Jump out if you sink. My map is frozen into the first wall. Bram, breathe fire to thaw my map.':
      [6.9896, 9.5267],
    'Two lights! The map shows Lark’s lantern at Snow Pass.': [16.7662, 4.34],
  },
};
