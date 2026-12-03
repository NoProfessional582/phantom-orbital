import asyncio
from pathlib import Path
import numpy as np


def runtime():
    assert (Path(__file__).parents[1] / 'engine.py').is_file(), 'PTT engine not implemented'
    from engine import Engine
    return Engine


class Audio:
    def __init__(self):
        self.listening = False
        self.closes = 0
        self.played = []
    def start(self, level):
        self.listening = True
    def finish(self):
        self.listening = False
        return np.ones(1600, dtype=np.float32)
    def cancel(self):
        self.listening = False
        self.closes += 1
    def play(self, pcm, rate, cancelled, level):
        assert not self.listening
        self.played.append((len(pcm), rate))


class Models:
    device = 'cpu'
    def transcribe(self, pcm, trimmed=False):
        return 'synthetic request'
    def synthesize(self, text):
        return np.ones(100, dtype=np.float32), 22050


class AcceptedFilter:
    profile = {'fixture': True}
    def analyze(self, pcm, enrolling=False):
        return pcm, np.r_[1., np.zeros(255)]
    def accept(self, embedding):
        return True


def test_held_record_release_transcribes_only_final_text():
    async def run():
        audio, events = Audio(), []
        engine = runtime()(Models(), audio, events.append, AcceptedFilter())
        await engine.command({'type': 'mode', 'enabled': True})
        await engine.command({'type': 'start'})
        assert audio.listening
        await engine.command({'type': 'release'})
        await engine.wait()
        assert not audio.listening
        assert {'type': 'transcript', 'text': 'synthetic request', 'device': 'cpu'} in events
        assert all(not isinstance(v, np.ndarray) for event in events for v in event.values())
    asyncio.run(run())


def test_mute_cancels_pending_transcription_and_releases_mic():
    import threading
    entered, release = threading.Event(), threading.Event()
    class Slow(Models):
        def transcribe(self, pcm, trimmed=False):
            entered.set()
            release.wait(2)
            return 'must not be sent'
    async def run():
        audio, events = Audio(), []
        engine = runtime()(Slow(), audio, events.append, AcceptedFilter())
        await engine.command({'type': 'mode', 'enabled': True})
        await engine.command({'type': 'start'})
        await engine.command({'type': 'release'})
        await asyncio.to_thread(entered.wait, 1)
        await engine.command({'type': 'mute', 'muted': True})
        await engine.command({'type': 'start'})
        release.set()
        await engine.wait()
        assert not audio.listening and audio.closes > 0
        assert engine.state == 'muted'
        assert {'type': 'cancelled'} in events
        assert not any(e['type'] == 'transcript' for e in events)
    asyncio.run(run())


def test_speaking_never_listens_and_cancel_interrupts_playback():
    import threading
    entered = threading.Event()
    class Playing(Audio):
        def play(self, pcm, rate, cancelled, level):
            assert not self.listening
            entered.set()
            cancelled.wait(2)
            self.played.append((len(pcm), rate))
    async def run():
        audio, events = Playing(), []
        engine = runtime()(Models(), audio, events.append)
        await engine.command({'type': 'mode', 'enabled': True})
        await engine.command({'type': 'speak', 'chunks': ['Synthetic preview.']})
        await asyncio.to_thread(entered.wait, 1)
        assert engine.state == 'speaking'
        await engine.command({'type': 'start'})
        assert not audio.listening
        await engine.command({'type': 'cancel'})
        await engine.wait()
        assert engine.state == 'idle' and len(audio.played) == 1
    asyncio.run(run())


def test_discard_drops_a_capture_without_transcribing():
    async def run():
        audio, events = Audio(), []
        engine = runtime()(Models(), audio, events.append, AcceptedFilter())
        await engine.command({'type': 'mode', 'enabled': True})
        await engine.command({'type': 'start'})
        await engine.command({'type': 'discard'})
        await engine.command({'type': 'release'})
        await engine.wait()
        assert not audio.listening and engine.state == 'idle'
        assert not any(e['type'] == 'transcript' for e in events)
    asyncio.run(run())


def test_pending_start_listens_once_interrupted_speech_and_pause_settle():
    import threading
    entered = threading.Event()
    class Playing(Audio):
        def play(self, pcm, rate, cancelled, level):
            entered.set()
            cancelled.wait(2)
    async def run():
        audio, events = Playing(), []
        engine = runtime()(Models(), audio, events.append, AcceptedFilter())
        await engine.command({'type': 'mode', 'enabled': True})
        await engine.command({'type': 'pause', 'paused': True})
        await engine.command({'type': 'speak', 'chunks': ['Interrupt me.']})
        await asyncio.to_thread(entered.wait, 1)
        await engine.command({'type': 'cancel'})
        await engine.command({'type': 'start', 'pending': True})
        await engine.wait()
        await asyncio.sleep(0)
        assert not audio.listening  # still paused: the run is stopping
        await engine.command({'type': 'pause', 'paused': False})
        assert audio.listening and engine.state == 'listening'
        await engine.command({'type': 'release'})
        await engine.wait()
        assert any(e['type'] == 'transcript' for e in events)
    asyncio.run(run())


def test_release_before_a_pending_start_cancels_it():
    async def run():
        audio, events = Audio(), []
        engine = runtime()(Models(), audio, events.append, AcceptedFilter())
        await engine.command({'type': 'mode', 'enabled': True})
        await engine.command({'type': 'pause', 'paused': True})
        await engine.command({'type': 'start', 'pending': True})
        await engine.command({'type': 'release'})
        await engine.command({'type': 'pause', 'paused': False})
        assert not audio.listening
    asyncio.run(run())


def test_next_sentence_is_synthesized_while_the_current_one_plays():
    import threading
    playing, synthesized_second = threading.Event(), threading.Event()
    class Recording(Models):
        def synthesize(self, text):
            if text == 'Second.':
                synthesized_second.set()
            return super().synthesize(text)
    class Slow(Audio):
        def play(self, pcm, rate, cancelled, level):
            if not self.played:
                playing.set()
                assert synthesized_second.wait(2), 'second sentence waited for playback'
            self.played.append((len(pcm), rate))
    async def run():
        audio, events = Slow(), []
        engine = runtime()(Recording(), audio, events.append)
        await engine.command({'type': 'mode', 'enabled': True})
        await engine.command({'type': 'speech-begin', 'stream': 's'})
        await engine.command({'type': 'speech-append', 'stream': 's', 'seq': 0, 'text': 'First.'})
        await engine.command({'type': 'speech-append', 'stream': 's', 'seq': 1, 'text': 'Second.'})
        await engine.command({'type': 'speech-finish', 'stream': 's'})
        await engine.wait()
        assert len(audio.played) == 2
        assert [e['seq'] for e in events if e['type'] == 'speech-ack'] == [0, 1]
        assert {'type': 'speech-done', 'stream': 's', 'played': True} in events
    asyncio.run(run())
