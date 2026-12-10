export function attachAudioDiagnostics(audioElements, log) {
  for (const audio of audioElements) {
    for (const type of ["play", "pause", "ended", "error"]) {
      audio.addEventListener(type, () => log({ kind: "audio", element: audio.id, event: type,
        currentTime: Number(audio.currentTime?.toFixed?.(3) || 0), error: audio.error?.message || null }));
    }
  }
}
