import { Card } from './Card.js';
import { Ui } from '../../ui.js';
import { loadEmployee } from '@/lib/roster.js';
export default function Employee() { return Ui(Card(loadEmployee())); }
