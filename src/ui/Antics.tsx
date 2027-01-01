// Two small jokes for the buttons under the message box. They pop up when you point at one, do their thing, and stand still.

/** An arm, for effort: one line from the shoulder, around the fist and back, left open where the rest of you would be. It flexes twice. How it looks relaxed is in styles.css, with matching points. */
export const Arm = () => (
  <i className="antic arm"><svg width={14} height={14} viewBox="-1 0 24 24" aria-hidden="true">
    <linearGradient id="arm-fade" gradientUnits="userSpaceOnUse" x1="11" x2="22.4" y1="0" y2="0"><stop stopColor="currentColor" stopOpacity="0.2" /><stop offset="1" stopColor="currentColor" stopOpacity="0" /></linearGradient>
    <path fill="url(#arm-fade)" d="M22.4 13.6C20.8 13.1 19.0 9.6 15.8 9.6C13.0 9.6 11.0 12.8 9.8 15.6C9.8 13.3 9.6 11.6 9.1 9.8C9.9 9.3 10.8 8.6 11.2 7.7C12.0 5.8 11.7 3.0 10.1 1.9C8.4 0.8 5.3 1.2 4.0 2.8C2.8 4.6 3.1 7.9 4.2 9.8C3.1 12.9 2.3 16.1 2.4 18.6C2.4 20.6 3.6 21.7 5.6 21.7C11.0 22.0 17.0 21.8 22.4 20.8" />
  </svg></i>
);

/** A robot's head, for the model. It looks to one side, then the other. */
export const Robot = () => (
  <i className="antic robot"><svg width={16} height={16} viewBox="0 0 20 20" aria-hidden="true">
    <g className="head"><path d="M3.5 9.5a3 3 0 0 1 3-3h7a3 3 0 0 1 3 3v4.5a3 3 0 0 1-3 3h-7a3 3 0 0 1-3-3ZM10 6.3V3.6M1.3 10.8v2.6M18.7 10.8v2.6M10 2.6h.01" /></g>
    <g className="eyes"><path d="M7.4 11.6h.01M12.6 11.6h.01" /></g>
  </svg></i>
);
