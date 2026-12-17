const paths = {
  folder: 'M2 19V5h7l3 3h10v11z',
  save: 'M4 3h13l4 4v14H3V3z M8 3v6h8V3M7 21v-8h10v8',
  arrow: 'M4 12h16m-7-7 7 7-7 7',
  out: 'M6 18 18 6 M7 6h11v11',
  cube: 'M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5M12 12v10',
  plus: 'M12 3v18M3 12h18',
  minus: 'M3 12h18',
  left: 'M20 12H4m7-7-7 7 7 7',
  up: 'M12 20V4m-7 7 7-7 7 7',
  down: 'M12 4v16m-7-7 7 7 7-7',
  prev: 'M5 5v14 M19 5 8 12l11 7z',
  next: 'M19 5v14 M5 5l11 7-11 7z',
  play: 'M6 3v18l15-9z',
  pause: 'M7 4h3v16H7zM14 4h3v16h-3z',
  undo: 'M3 11 9 5M3 11l6 6M3 11h11a6 6 0 0 1 6 6',
  redo: 'M21 11 15 5M21 11l-6 6M21 11H10a6 6 0 0 0-6 6',
  reset: 'M3 10a9 9 0 1 1 2 8M3 4v6h6',
  close: 'M6 6l12 12M6 18 18 6',
  zoom: 'M16 16l5 5M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0',
  split: 'M12 2v20M8 5H3v14h5M16 5h5v14h-5M6 12h12m-3-3 3 3-3 3M9 9l-3 3 3 3',
  person: 'M3 21v-2a6 6 0 0 1 6-6h6a6 6 0 0 1 6 6v2M16 6a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  face: 'M3 8V3h5m8 0h5v5M3 16v5h5m8 0h5v-5M9 9v1m6-1v1m-6 5q3 2 6 0',
  neck: 'M9 4v7q0 4-6 5v4m12-16v7q0 4 6 5v4M8 18q4 2 8 0',
  download: 'M12 2v13m-5-5 5 5 5-5M4 16v5h16v-5',
  home: 'M2 11 12 2l10 9M5 9v12h5v-7h4v7h5V9',
  check: 'M5 12l4 4 10-10',
  info: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 11v5m0-9v.4',
};
export function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      aria-hidden="true"
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill={['play', 'pause', 'prev', 'next'].includes(name) ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
