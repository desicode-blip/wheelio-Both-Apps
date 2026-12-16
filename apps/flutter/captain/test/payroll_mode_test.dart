import 'dart:io';
import 'dart:ui' as ui;
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:washkrew_captain/data/store.dart';
import 'package:washkrew_captain/features/payroll_mode.dart';
import 'package:washkrew_captain/screens/account.dart' show WChangePhoneScreen;
import 'package:washkrew_captain/screens/wash.dart' show JobDoneScreen;
import 'package:washkrew_ui/washkrew_ui.dart';

// OP-PAYROLL (7 Dec 2026): payroll Captains see planned jobs only, their work instead of
// rupees, and a WhatsApp card for the first before/after photo. Regular Captains see none.
final _key = GlobalKey();
const _dir = String.fromEnvironment('PAYROLL_CAPTURE_DIR');
Future<void> _shot(WidgetTester t, String name) async {
  if (_dir.isEmpty) return;
  await t.runAsync(() async {
    final b = _key.currentContext!.findRenderObject()! as RenderRepaintBoundary;
    final img = await b.toImage(pixelRatio: 1.5);
    final d = await img.toByteData(format: ui.ImageByteFormat.png);
    File('$_dir/$name.png').writeAsBytesSync(d!.buffer.asUint8List());
  });
}

class LiveStore extends CaptainStore {
  @override
  bool get isLive => true;
}

String get _today => DateTime.now().toIso8601String().substring(0, 10);
Map<String, dynamic> _order(String id, String status, {Map<String, dynamic> evidence = const {}, Map<String, dynamic>? sent}) => {
  'id': id, 'operatingModel': 'payroll', 'captainId': 'capA', 'customerWhatsApp': '+919876543210', 'customerFirstName': 'Ravi',
  'plate': 'KA01AB1234', 'status': status, 'day': _today, 'evidence': evidence, 'whatsappPhotos': ?sent,
};

LiveStore _payroll({String employment = 'payroll'}) {
  final s = LiveStore()..liveUid = 'capA'..signedUp = true;
  s.liveCaptain = {'employment': employment, 'features': {'customerWhatsAppPhotos': employment == 'payroll', 'cantDoButton': employment == 'payroll'}};
  return s;
}

void main() {
  setUpAll(() async {
    if (_dir.isEmpty) return;
    final l = FontLoader('packages/washkrew_ui/Roboto');
    for (final n in ['Regular', 'Medium', 'SemiBold', 'Bold']) {
      l.addFont(rootBundle.load('packages/washkrew_ui/lib/fonts/Roboto-$n.ttf'));
    }
    await l.load();
    await (FontLoader('MaterialIcons')..addFont(rootBundle.load('fonts/MaterialIcons-Regular.otf'))).load();
  });

  test('only payroll Captains get WhatsApp photo prompts, once per photo set', () {
    final s = _payroll();
    s.liveOrders['a'] = _order('a', 'washing', evidence: {'before_0': {'path': 'x'}});
    s.liveOrders['b'] = _order('b', 'photosReady', evidence: {'before_0': {'path': 'x'}, 'after_0': {'path': 'y'}}, sent: {'before': 1});
    s.liveOrders['c'] = _order('c', 'onTheWay');
    expect(s.whatsAppPrompts.map((p) => '${p.orderId}/${p.stage}'), ['a/before', 'b/after']);
    s.whatsAppDismissed.add('a/before');
    expect(s.whatsAppPrompts.map((p) => '${p.orderId}/${p.stage}'), ['b/after']);
    final regular = _payroll(employment: 'marketplace')..liveOrders['a'] = _order('a', 'washing', evidence: {'before_0': {'path': 'x'}});
    expect(regular.payrollCaptain, isFalse);
    expect(regular.whatsAppPrompts, isEmpty);
    s.dispose();
    regular.dispose();
  });

  Future<void> pump(WidgetTester t, CaptainStore s, Widget child) async {
    t.view.physicalSize = const Size(780, 1688);
    t.view.devicePixelRatio = 2;
    addTearDown(t.view.resetPhysicalSize);
    addTearDown(t.view.resetDevicePixelRatio);
    final r = WRouterC();
    await t.pumpWidget(RepaintBoundary(key: _key, child: CaptainScope(store: s, router: r, child: MaterialApp(
      debugShowCheckedModeBanner: false,
      home: Material(color: WColor.canvas, child: ListenableBuilder(listenable: s, builder: (_, _) => child)),
    ))));
    await t.pumpAndSettle();
  }

  testWidgets('the WhatsApp card names the customer and the photo', (t) async {
    final s = _payroll()..liveOrders['a'] = _order('a', 'washing', evidence: {'before_0': {'path': 'x'}});
    await pump(t, s, const WhatsAppPhotoCard(orderId: 'a', stage: 'before'));
    expect(find.text('Send the before photo to Ravi'), findsOneWidget);
    expect(find.text('Open WhatsApp'), findsOneWidget);
    await _shot(t, 'whatsapp_card');
    s.dispose();
  });

  testWidgets('a payroll Captain sees work done, not rupees', (t) async {
    final s = _payroll()
      ..liveOrders['a'] = _order('a', 'approved')
      ..liveOrders['b'] = _order('b', 'onTheWay');
    await pump(t, s, const PayrollWorkTab());
    expect(find.text('My work'), findsOneWidget);
    expect(find.text('1 / 2'), findsOneWidget);
    expect(find.textContaining('₹'), findsNothing);
    await _shot(t, 'my_work');
    s.dispose();
  });

  // 16 Dec 2026 (Aman): a payroll Captain's job-done screen says the job is done, with no money,
  // and it changes the moment the admin switches the Captain back to marketplace.
  testWidgets('job done: success message for payroll, money for marketplace, switches at once', (t) async {
    final s = _payroll();
    await pump(t, s, const JobDoneScreen());
    expect(find.text('Job done successfully!'), findsOneWidget);
    expect(find.textContaining('₹'), findsNothing);
    await _shot(t, 'job_done_payroll');
    s.set(() => s.liveCaptain = {'employment': 'marketplace', 'features': {}});
    await t.pumpAndSettle();
    expect(find.text('Job done successfully!'), findsNothing);
    s.dispose();
  });

  // 16 Dec 2026 (Aman): the phone number can't be changed in the app; the Captain calls WashKrew.
  testWidgets('phone number is read only, with a call button', (t) async {
    final s = _payroll()..phone = '9876543210';
    await pump(t, s, const WChangePhoneScreen());
    expect(find.text('Call WashKrew'), findsOneWidget);
    expect(find.text('Send code'), findsNothing);
    expect(find.byType(TextField), findsNothing);
    await _shot(t, 'phone_read_only');
    s.dispose();
  });
}
