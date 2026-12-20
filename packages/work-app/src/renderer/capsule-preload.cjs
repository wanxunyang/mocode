const { contextBridge, ipcRenderer } = require('electron');

const action = (type, fields) => ipcRenderer.invoke('capsule:action', { type, ...fields });
contextBridge.exposeInMainWorld('capsule', {
  ready: () => action('ready'),
  openMic: () => action('openMic'),
  mute: () => action('mute'),
  stop: () => action('stop'),
  fresh: () => action('fresh'),
  expand: () => action('expand'),
  speech: (generation, startedAt) => action('speech', { generation, startedAt }),
  segment: (generation, segmentId, samples, sampleRate, startedAt, endedAt) =>
    action('segment', { generation, segmentId, samples, sampleRate, startedAt, endedAt }),
  onState(callback) {
    const receive = (_event, state) => callback(state);
    ipcRenderer.on('capsule:state', receive);
    return () => ipcRenderer.removeListener('capsule:state', receive);
  },
});
