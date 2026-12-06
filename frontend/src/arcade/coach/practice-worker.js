import {practicePlan} from './practice.js';

self.onmessage = ({data}) => self.postMessage(practicePlan(data));
