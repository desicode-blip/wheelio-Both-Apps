// 6 Dec 2026 (Aman): work goes on offline; photos and steps send by themselves later.
import 'dart:io';
import 'dart:typed_data';
import 'package:flutter_test/flutter_test.dart';
import 'package:washkrew_captain/data/evidence_uploads.dart';
import 'package:washkrew_captain/data/offline_work.dart';
import 'package:washkrew_captain/data/store.dart';

class _NoNet implements Exception {
  final String code = 'unavailable';
}

class _Refused implements Exception {
  final String code = 'failed-precondition';
  @override
  String toString() => 'refused';
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test('network errors are retried by themselves; real refusals are not', () {
    expect(isNetworkError(const SocketException('down')), isTrue);
    expect(isNetworkError(_NoNet()), isTrue);
    expect(isNetworkError(_Refused()), isFalse);
  });

  test('a photo taken offline keeps retrying and sends once the network is back', () async {
    var calls = 0;
    final done = <String>[];
    final q = EvidenceUploads(() {}, autoRetry: isNetworkError, onDone: done.add);
    q.add('job/before_0', Uint8List.fromList([1]), () async {
      calls++;
      if (calls < 2) throw _NoNet();
    });
    await Future<void>.delayed(const Duration(milliseconds: 50));
    expect(q.entries['job/before_0']!.waiting, isTrue);
    expect(q.entries['job/before_0']!.state, EvidenceSendState.uploading);
    await q.entries['job/before_0']!.pending;
    expect(calls, 2);
    expect(q.entries['job/before_0']!.state, EvidenceSendState.done);
    expect(done, ['job/before_0']);
  });

  test('steps go in order, wait out no network, and a refusal drops that job\'s later steps', () async {
    final sent = <String>[], refused = <String>[];
    var offline = true;
    final q = StepQueue(
      send: (s) async {
        if (offline) throw _NoNet();
        if (s.action == 'finish' && s.jobId == 'b') throw _Refused();
        sent.add('${s.jobId}:${s.action}');
      },
      changed: () {},
      onRefused: (s, e) => refused.add('${s.jobId}:${s.action}'),
    );
    for (final (j, a) in [('a', 'arrived'), ('a', 'start'), ('b', 'finish'), ('b', 'noteHeard'), ('c', 'arrived')]) {
      q.add(PendingStep(jobId: j, action: a, tappedAt: 1));
    }
    await Future<void>.delayed(const Duration(milliseconds: 50));
    expect(q.waitingForNetwork, isTrue);
    expect(sent, isEmpty);
    offline = false;
    await Future<void>.delayed(const Duration(seconds: 4));
    expect(sent, ['a:arrived', 'a:start', 'c:arrived']);
    expect(refused, ['b:finish']);
    expect(q.steps, isEmpty);
    expect(q.waitingForNetwork, isFalse);
  });

  test('PendingStep survives a save and reload', () {
    final s = PendingStep(jobId: 'j', action: 'finish', tappedAt: 42, early: true, skipPhotoAi: true, checkFirst: true);
    final back = PendingStep.fromJson(s.toJson())!;
    expect([back.jobId, back.action, back.tappedAt, back.early, back.skipPhotoAi, back.checkFirst], ['j', 'finish', 42, true, true, true]);
  });

  test('a queued step shows on screen at once (job moves on before the server answers)', () {
    final s = _LiveStore();
    s.liveOrders['job'] = {'id': 'job', 'status': 'onTheWay', 'captainId': 'me'};
    s.startJob('job');
    s.stepQueue.steps.add(PendingStep(jobId: 'job', action: 'arrived', tappedAt: 5));
    s.stepQueue.steps.add(PendingStep(jobId: 'job', action: 'start', tappedAt: 6));
    s.receiveLiveOrders(s.liveUid, [{'id': 'job', 'status': 'onTheWay', 'captainId': 'me'}], fromCache: true);
    expect(s.liveOrders['job']!['status'], 'washing');
    expect(s.liveOrders['job']!['arrivedAt'], isNotNull);
    s.stepQueue.steps.clear();
    s.receiveLiveOrders(s.liveUid, [{'id': 'job', 'status': 'onTheWay', 'captainId': 'me'}], fromCache: true);
    expect(s.liveOrders['job']!['status'], 'onTheWay');
    s.dispose();
  });
}

class _LiveStore extends CaptainStore {
  @override
  bool get isLive => true;
}

