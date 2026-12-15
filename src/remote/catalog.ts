/** The app keeps a local catalog socket and pipes a separate link per connected machine. */
export type Announcement = { kind: 'machines'; machines: string[] } | { kind: 'link'; machine: string };
export type Connect = { kind: 'connect'; machine: string };
