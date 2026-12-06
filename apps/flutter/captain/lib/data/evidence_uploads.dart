import 'dart:async';
import 'dart:typed_data';

enum EvidenceSendState { uploading, done, failed }

class EvidenceUpload {
  EvidenceUpload(this.bytes, this.send);
  final Uint8List bytes;
  final Future<void> Function() send;
  EvidenceSendState state = EvidenceSendState.uploading;
  Object? error;
  Future<void>? pending;
  /// 6 Dec: waiting for the network; it retries by itself.
  bool waiting = false;
}

/// Captures advance locally; progression still waits for real server evidence.
class EvidenceUploads {
  /// [autoRetry] (6 Dec, Aman): errors it returns true for (no network) are retried by
  /// themselves with a growing pause, so a capture made offline sends once back online.
  /// [onDone] runs once a capture is confirmed (to drop its saved copy).
  EvidenceUploads(this.changed, {this.autoRetry, this.onDone});
  final void Function() changed;
  final bool Function(Object error)? autoRetry;
  final void Function(String key)? onDone;
  final Map<String, EvidenceUpload> entries = {};

  void add(String key, Uint8List bytes, Future<void> Function() send) {
    if (entries[key]?.pending != null) throw StateError('This photo is still sending.');
    final entry = EvidenceUpload(bytes, send);
    entries[key] = entry;
    _start(key, entry);
  }

  void _start(String key, EvidenceUpload entry) {
    entry.state = EvidenceSendState.uploading;
    entry.error = null;
    Future<void> attempt() async {
      var pause = 3;
      while (true) {
        try {
          await entry.send();
          entry.waiting = false;
          return;
        } catch (error) {
          if (autoRetry == null || !autoRetry!(error) || !identical(entries[key], entry)) rethrow;
          if (!entry.waiting) {
            entry.waiting = true;
            changed();
          }
          await Future<void>.delayed(Duration(seconds: pause));
          pause = pause >= 60 ? 60 : pause * 2;
        }
      }
    }
    final task = attempt().then((_) {
      entry.state = EvidenceSendState.done;
      onDone?.call(key);
    }, onError: (Object error) {
      entry.state = EvidenceSendState.failed;
      entry.error = error;
    });
    entry.pending = task;
    unawaited(task.whenComplete(() {
      entry.pending = null;
      if (identical(entries[key], entry)) changed();
    }));
    changed();
  }

  Future<void> retry(String key) async {
    final entry = entries[key];
    if (entry == null) return;
    if (entry.state == EvidenceSendState.failed) _start(key, entry);
    await entry.pending;
    if (entry.error != null) throw entry.error!;
  }

  Future<void> flush(Iterable<String> keys) async {
    await Future.wait(keys.map(retry));
  }

  void clear() => entries.clear();
}
