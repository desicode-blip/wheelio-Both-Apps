// 3 Dec 2026 (Aman): from Go online to "documents submitted" one step leads straight into
// the next, never back to Home in between; approval is celebrated wherever the Captain is.
import 'package:flutter_test/flutter_test.dart';
import 'package:washkrew_captain/data/store.dart';
import 'package:washkrew_captain/screens/onboarding.dart';

class LiveState extends CaptainStore {
  @override
  bool get isLive => true;
}

LiveState _captain({bool area = true}) {
  final s = LiveState()..registered = true..name = 'Prad Test';
  s.liveConfig = {'coveragePolicy': 'captainAreaV1', 'training': {'enabled': false, 'required': false}};
  s.liveCaptain = {if (area) 'serviceArea': {'label': 'Work area', 'radiusKm': 3, 'center': {'latitude': 17.4, 'longitude': 78.4}}};
  s.refreshKycSteps();
  return s;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test('each finished step opens the next one, with a confirmation', () {
    final s = _captain(), r = WRouterC();
    s.complete(KycStep.aadhaar);
    continueOnboarding(s, r, done: 'Aadhaar saved');
    expect(r.path.map((e) => e.route.n), [N.steps, N.selfie]);
    expect(s.toast, 'Aadhaar saved');
    s..complete(KycStep.photo)..complete(KycStep.bank);
    continueOnboarding(s, r);
    expect(r.path.map((e) => e.route.n), [N.steps, N.rules]);
    s.dispose();
    r.dispose();
  });

  test('no serving area yet: setup starts with it; a missing name is asked first', () {
    final s = _captain(area: false), r = WRouterC();
    continueOnboarding(s, r);
    expect(r.path.map((e) => e.route.n), [N.workSetup]);
    s.name = '';
    continueOnboarding(s, r);
    expect(r.last?.n, N.signUp);
    s.dispose();
    r.dispose();
  });

  test('once submitted, Home takes over with the submitted message', () {
    final s = _captain()..kycStatus = 'underReview', r = WRouterC()..go(N.rules);
    continueOnboarding(s, r);
    expect(r.path, isEmpty);
    expect(s.reviewNoticePending, isTrue);
    s.dispose();
    r.dispose();
  });
}
