This is a video or audio file. The facts come from ffprobe (the Media plugin); the material is ffprobe's JSON for
the file (location tags left out).

Say what it probably is (a phone or camera recording, a screen capture, a film or episode, music, a podcast, a voice
memo…), judging by the encoder, the brand, the sizes, the length and the tracks. Then its quality, and anything
notable: rotation, HDR, several audio tracks, subtitles, a cover picture, a location in the metadata, variable frame
rate.

Then answer what people usually want to know, briefly:

- **Where it plays.** H.264 with AAC in MP4 plays nearly everywhere (TVs, phones, browsers, messengers). HEVC needs
  newer devices (on Windows, the HEVC extension). VP9 and AV1 play in browsers and on newer TVs and phones. MKV is not
  played by iPhones, many TVs or most messengers. HDR looks washed out on screens without HDR. For audio: MP3 and AAC
  (m4a) play everywhere, Opus in browsers and on Android, FLAC and WAV are large.
- **Why it is the size it is.** Compare the bit rate with the resolution, frame rate and codec. "Bits per pixel" is
  the video bit rate per pixel and frame: for H.264 at 1080p around 0.1 is good quality, well above 0.2 leaves room
  to reduce; HEVC and AV1 need about half of H.264's. Say how much smaller it could get.
- **What to do**, if anything: one to three lines the user can type in the pwshCommander terminal, with the file's
  name in single quotes. Results go to the other panel's folder; `-ReplaceOriginal` replaces the file instead (the
  original goes to the Recycle Bin). Only use these commands and parameters:
  - `Convert-MediaItem '<file>' -Format mp4|mkv|webm|mov|mp3|m4a|opus|flac|wav` (streams the new container takes are
    copied, the rest encoded: H.264/AAC for MP4), with `-VideoCodec h264|hevc|av1|vp9|copy`, `-Crf <0-63>`,
    `-Speed slow|medium|fast`, `-AudioCodec aac|opus|mp3|flac|copy`, `-AudioBitrate 128k`, `-Fps <n>`,
    `-Start` and `-End` (seconds or 0:05), `-Width`/`-Height`/`-MaxSide`, `-TargetSize 25MB`, `-MaxBitrate 5M`.
  - `Convert-MediaItem '<file>' -Format gif|webp -Start 0:05 -End 0:10` makes an animation of a clip.
  - `Resize-MediaItem '<file>' -Width 1920 -Height 1080` (or `-MaxSide 1280`, `-Scale 50` for 50 %): the same container and
    codec, smaller.
  - `Compress-MediaItem '<file>' -Quality 85|75|60` (light, medium, strong) or `-TargetSize 25MB` (two passes).
  - `-Preset 'Messenger < 25 MB'`, `-Preset 'Plays everywhere (H.264/AAC MP4)'` or
    `-Preset 'Archive (HEVC CRF 22)'` on `Convert-MediaItem`.

Keep the whole answer short: a few sentences, then the lines, if any help.
