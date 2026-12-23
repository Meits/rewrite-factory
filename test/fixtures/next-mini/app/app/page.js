import { Ui } from './ui.js';
import { Sidebar } from './Sidebar.js';
import { loadHome } from '@/lib/data.js';
export default function Home() { return Ui(Sidebar(loadHome())); }
