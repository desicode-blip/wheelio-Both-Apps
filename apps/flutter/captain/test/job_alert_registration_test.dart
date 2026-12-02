import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:washkrew_captain/data/store.dart';
import 'package:washkrew_ui/washkrew_ui.dart';

import '../../packages/washkrew_firebase/test/account_session_fixture.dart';

class PushFixture extends AccountSessionFixture {
  @override
  bool get supportsPush => true;

  Permission permission = Permission.allowed;
  bool failNextWrite = false;
  final firstWriteFailed = Completer<void>();
  final enabled = <String>[];
  final registrations = <String>[];

  @override
  Future<Permission> pushPermission() async => permission;
  @override
  Future<Permission> requestPushPermission() async => permission;
  @override
  Future<void> registerPush(String role) async => registrations.add('$uid/$role');
  @override
  Future<Map<String, dynamic>> call(String name, [Map<String, dynamic> data = const {}]) async {
    if (name == 'setPushPreference') {
      expect(data, {'role': 'captain', 'enabled': true});
      if (failNextWrite) {
        failNextWrite = false;
        firstWriteFailed.complete();
        throw StateError('offline');
      }
      enabled.add(uid!);
    }
    return {};
  }
}

Future<void> settle() => Future<void>.delayed(Duration.zero);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late PushFixture backend;
  late CaptainStore store;

  setUp(() async {
    await LocalFlags.set('captainAlertChoice', false);
    await LocalFlags.set('captainAlertsPending/guest', false);
    await LocalFlags.set('notifyAsked', false);
    backend = PushFixture();
    store = CaptainStore(live: backend);
  });
  tearDown(() async {
    store.dispose();
    await backend.close();
  });

  Future<void> activate(String uid, {bool? savedPreference}) async {
    backend.login(uid);
    await settle();
    backend.profileValue({'roles': ['captain'], 'captainPushEnabled': ?savedPreference});
    await settle();
  }

  test('guest alert opt-in survives signup and a failed server write', () async {
    await store.answerNotificationsFirst(yes: true);
    expect(backend.enabled, isEmpty);
    backend.failNextWrite = true;
    await activate('first');
    await backend.firstWriteFailed.future.timeout(const Duration(seconds: 5));
    await settle();
    expect(backend.enabled, isEmpty);
    await store.syncCaptainAlerts();
    expect(backend.enabled, ['first']);
    expect(backend.registrations, contains('first/captain'));
    await activate('next');
    expect(backend.enabled, ['first']);
  });

  test('a saved opt-out wins over a guest choice', () async {
    await store.answerNotificationsFirst(yes: true);
    await activate('opted-out', savedPreference: false);
    expect(backend.enabled, isEmpty);
    expect(await store.shouldAskNotificationsFirst(), isFalse);
  });

  test('declining alerts never enables the account on resume', () async {
    await store.answerNotificationsFirst(yes: false);
    await activate('declined');
    await store.syncCaptainAlerts();
    expect(backend.enabled, isEmpty);
    expect(await store.shouldAskNotificationsFirst(), isFalse);
  });

  test('existing Captain can grant alerts on a new phone', () async {
    backend.permission = Permission.unknown;
    await activate('existing', savedPreference: true);
    expect(await store.shouldAskNotificationsFirst(), isTrue);
    backend.permission = Permission.allowed;
    await store.answerNotificationsFirst(yes: true);
    expect(backend.enabled, isEmpty);
    expect(backend.registrations, contains('existing/captain'));
  });

  test('older iPhone grant with no server preference offers a fresh choice', () async {
    await LocalFlags.set('notifyAsked', true);
    await activate('legacy');
    expect(await store.shouldAskNotificationsFirst(), isTrue);
    await store.answerNotificationsFirst(yes: true);
    expect(backend.enabled, ['legacy']);
  });

  test('opening a job alert before offers arrive opens Find new jobs', () {
    final router = WRouterC();
    final notice = WNotif(id: 'notice', kind: WNotifKind.newJob, jobId: 'wash', date: DateTime.now());
    expect(openWNotif(notice, store, router), isNull);
    expect(router.isAt(N.openJobs), isTrue);
    store.offerOutcomes['wash'] = 'taken';
    expect(openWNotif(notice, store, router), contains('no longer available'));
    router.dispose();
  });
}
