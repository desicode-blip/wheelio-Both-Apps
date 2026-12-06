// 6 Dec 2026 (Aman): the Captain app keeps working without a network. Photos, the job
// selfie and the job steps (Arrived, Owner note heard, Start washing, Finish) are saved
// on the phone first and sent in order in the background, retrying until they go through.
// Paying, accepting a job and signing in still need the network (the server decides).
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:washkrew_ui/washkrew_ui.dart';

/// True for errors that mean "no connection right now", which are worth retrying.
bool isNetworkError(Object e) {
  if (e is SocketException || e is TimeoutException || e is HttpException) return true;
  // Firebase errors (functions, storage, auth) carry a string code.
  String? code;
  try { code = (e as dynamic).code as String?; } catch (_) {}
  if (code != null && const {'unavailable', 'deadline-exceeded', 'internal', 'unknown', 'retry-limit-exceeded', 'network-request-failed'}.contains(code)) return true;
  if (code != null) return false;
  final text = '$e'.toLowerCase();
  return text.contains('network') || text.contains('offline') || text.contains('timed out') || text.contains('connection');
}

/// A job step waiting to be sent.
class PendingStep {
  PendingStep({required this.jobId, required this.action, required this.tappedAt, this.early = false, this.skipPhotoAi = false, this.acknowledge = false, this.checkFirst = false});
  final String jobId, action;
  final int tappedAt;
  final bool early, skipPhotoAi, acknowledge, checkFirst;

  Map<String, dynamic> toJson() => {'jobId': jobId, 'action': action, 'tappedAt': tappedAt, 'early': early, 'skipPhotoAi': skipPhotoAi, 'acknowledge': acknowledge, 'checkFirst': checkFirst};
  static PendingStep? fromJson(Object? j) {
    if (j is! Map || j['jobId'] is! String || j['action'] is! String || j['tappedAt'] is! int) return null;
    return PendingStep(jobId: j['jobId'] as String, action: j['action'] as String, tappedAt: j['tappedAt'] as int, early: j['early'] == true, skipPhotoAi: j['skipPhotoAi'] == true, acknowledge: j['acknowledge'] == true, checkFirst: j['checkFirst'] == true);
  }
}

/// Copies of captures and the step list, per account, in the app's private folder.
class OfflineDisk {
  OfflineDisk(this.account);
  final String account;
  Future<Directory?> _dir() async {
    if (kIsWeb) return null;
    try {
      final base = await Device.dataDir();
      return Directory('$base/washkrew_offline/${account.replaceAll(RegExp(r'[^A-Za-z0-9_-]'), '_')}')..createSync(recursive: true);
    } catch (_) {
      return null;
    }
  }

  static String _name(String key) => key.replaceAll(RegExp(r'[^A-Za-z0-9_-]'), '_');

  Future<void> saveCapture(String key, Uint8List bytes) async {
    final d = await _dir();
    try { await File('${d?.path}/${_name(key)}.jpg').writeAsBytes(bytes, flush: true); } catch (_) {}
    if (d != null) await _setManifest((m) => m['captures'] = {...(m['captures'] as Map? ?? {}), key: _name(key)});
  }

  Future<void> dropCapture(String key) async {
    final d = await _dir();
    if (d == null) return;
    try { await File('${d.path}/${_name(key)}.jpg').delete(); } catch (_) {}
    await _setManifest((m) => (m['captures'] as Map? ?? {}).remove(key));
  }

  Future<void> saveSteps(List<PendingStep> steps) => _setManifest((m) => m['steps'] = [for (final s in steps) s.toJson()]);

  /// What was still waiting when the app last closed.
  Future<(Map<String, Uint8List>, List<PendingStep>)> restore() async {
    final d = await _dir();
    if (d == null) return (<String, Uint8List>{}, <PendingStep>[]);
    final m = await _manifest(d);
    final captures = <String, Uint8List>{};
    for (final e in (m['captures'] as Map? ?? {}).entries) {
      try { captures[e.key as String] = await File('${d.path}/${e.value}.jpg').readAsBytes(); } catch (_) {}
    }
    return (captures, [for (final s in m['steps'] as List? ?? []) ?PendingStep.fromJson(s)]);
  }

  Future<Map<String, dynamic>> _manifest(Directory d) async {
    try {
      final f = File('${d.path}/manifest.json');
      if (await f.exists()) return Map<String, dynamic>.from(jsonDecode(await f.readAsString()) as Map);
    } catch (_) {}
    return {};
  }

  Future<void> _chain = Future.value();
  Future<void> _setManifest(void Function(Map<String, dynamic>) change) {
    final next = _chain.then((_) async {
      final d = await _dir();
      if (d == null) return;
      final m = await _manifest(d);
      change(m);
      try { await File('${d.path}/manifest.json').writeAsString(jsonEncode(m), flush: true); } catch (_) {}
    });
    _chain = next.catchError((Object _) {});
    return next;
  }
}

/// Sends job steps one at a time, in order. A step waits for its job's photos; no
/// network means wait and retry; a refusal from the server is reported and dropped.
class StepQueue {
  StepQueue({required this.send, required this.changed, required this.onRefused});
  final Future<void> Function(PendingStep step) send;
  final void Function() changed;
  final void Function(PendingStep step, Object error) onRefused;
  OfflineDisk? disk;
  final List<PendingStep> steps = [];
  bool waitingForNetwork = false;
  bool _running = false, _stopped = false;

  void add(PendingStep step) {
    steps.add(step);
    unawaited(disk?.saveSteps(steps));
    changed();
    _run();
  }

  void restore(List<PendingStep> saved) {
    steps.addAll(saved);
    if (saved.isNotEmpty) _run();
  }

  bool pendingFor(String jobId, String action) => steps.any((s) => s.jobId == jobId && s.action == action);

  void stop() => _stopped = true;

  Future<void> _run() async {
    if (_running || _stopped) return;
    _running = true;
    var pause = 3;
    while (steps.isNotEmpty && !_stopped) {
      final step = steps.first;
      try {
        await send(step);
        pause = 3;
        if (waitingForNetwork) {
          waitingForNetwork = false;
          changed();
        }
        steps.removeAt(0);
      } catch (e) {
        if (isNetworkError(e)) {
          if (!waitingForNetwork) {
            waitingForNetwork = true;
            changed();
          }
          await Future<void>.delayed(Duration(seconds: pause));
          pause = pause >= 60 ? 60 : pause * 2;
          continue;
        }
        steps.removeAt(0);
        // Later steps of the same job can't go through after a refused one.
        steps.removeWhere((s) => s.jobId == step.jobId);
        onRefused(step, e);
      }
      unawaited(disk?.saveSteps(steps));
      changed();
    }
    _running = false;
  }
}
