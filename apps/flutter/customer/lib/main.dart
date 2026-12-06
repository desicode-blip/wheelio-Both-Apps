// WashKrew Customer app. One Flutter codebase: web first, then iOS, then Android.
// Ported from apps/ios/Customer. See docs/FLUTTER.md.

import 'dart:async';
import 'package:flutter/material.dart';
import 'package:washkrew_ui/washkrew_ui.dart';
import 'package:washkrew_firebase/washkrew_firebase.dart';

import 'data/store.dart';
import 'purchase/wash_choice.dart';
import 'screens/vehicle_detail.dart';
import 'features/vehicle_care_screens.dart';
import 'features/preview_features.dart';
import 'screens/auth_pay.dart';
import 'screens/booking.dart';
import 'screens/gallery.dart';
import 'screens/home.dart';
import 'screens/live.dart';
import 'screens/notifications.dart';
import 'screens/problem.dart';
import 'screens/start.dart';
import 'screens/support.dart';
import 'screens/coupons.dart';

Future<void> main() => launchWashKrew(captain: false, demo: const CustomerApp());

class CustomerApp extends StatefulWidget {
  const CustomerApp({super.key});
  @override
  State<CustomerApp> createState() => _CustomerAppState();
}

class _CustomerAppState extends State<CustomerApp> with WidgetsBindingObserver {
  final store = AppStore(live: WashKrewRuntime.backend);
  final router = AppRouter();
  Timer? _freshnessTimer;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    store.refreshSystemPermission();
    // v2 (12 Nov, Aman): no permission burst at launch. Notifications are asked on the
    // "only what matters" screen; camera, microphone and location when first used.
    if(store.isLive)_freshnessTimer=Timer.periodic(const Duration(seconds:30),(_){if(mounted&&Device.appIsActive)store.changed();});
    store.live?.listenPush('customer',(id){if(mounted){store.set(()=>store.currentOrderId=id);router.push(R(N.live,id:id));}});
    // On a laptop there's no phone to call from: say so instead of dialling.
    Support.onUnavailable=(message)=>store.set(()=>store.toast=message);
    Support.onCallUnavailable = (n) => store.set(() => store.toast = 'Calls work on your phone: ${Fmt.phone(n.replaceFirst('+91', ''))}');
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState s) {
    if (s == AppLifecycleState.resumed) {
      store.refreshSystemPermission();
      store.live?.registerPush('customer').catchError((Object _) {});
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _freshnessTimer?.cancel();
    store.dispose();
    router.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AppScope(
    store: store,
    router: router,
    child: MaterialApp(
      title: '${Brand.name} – ${Brand.tagline}',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(
        fontFamily: wFont,
        colorScheme: ColorScheme.fromSeed(seedColor: WColor.primary, primary: WColor.primary),
        scaffoldBackgroundColor: WColor.white,
        splashFactory: NoSplash.splashFactory,
        highlightColor: Colors.transparent,
        textSelectionTheme: const TextSelectionThemeData(cursorColor: WColor.primary, selectionColor: WColor.primaryTint),
      ),
      // The app keeps its phone layout on every screen size (docs/FLUTTER.md).
      builder: (context, child) => PhoneFrame(
        child: DemoLabel(child: child!),
      ),
      home: const _Root(),
    ),
  );
}

class _Root extends StatefulWidget {
  const _Root();
  @override State<_Root> createState()=>_RootState();
}
class _RootState extends State<_Root> {
  int? observedReset;
  bool resetting=false;

  @override
  Widget build(BuildContext context) {
    final store = context.store, router = context.router;
    observedReset ??= store.accountResetRevision;
    if(observedReset != store.accountResetRevision){
      observedReset=store.accountResetRevision;resetting=true;
      WidgetsBinding.instance.addPostFrameCallback((_){if(mounted){router.resetAccountNavigation();setState(()=>resetting=false);}});
    }
    if(resetting)return const Material(color:WColor.white,child:WelcomeScreen());
    if (store.isLive && !store.backendReady) {
      return WScreen(
        children: [
          const WTitleBlock('Loading ${Brand.name}…'),
          if (store.backendMessage != null) WText(store.backendMessage!, WType.body) else const Center(child: CircularProgressIndicator()),
          if (store.backendMessage != null) ...[
            const Gap(20),WButton('Retry',onTap:() {store.live!.refreshCatalog().catchError((Object e) {store.set(()=>store.backendMessage=backendError(e));});}),
          ],
        ],
      );
    }
    // 13 Nov (Aman): a name is mandatory. A signed-in account without one (the app was
    // closed on the name step) is sent back to it before anything else.
    if (store.isLive && store.isLoggedIn && store.customer!.name.trim().length < 2 && !router.isAt(N.name)) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        final c = store.customer;
        if (mounted && c != null && c.name.trim().length < 2 && !router.isAt(N.name)) router.go(N.name);
      });
    }
    return Material(
      color: WColor.white,
      child: Stack(
        children: [
          WNavStack<R>(router: router, root: store.isLoggedIn || store.hasSeenWelcome ? const MainTabs() : const WelcomeScreen(), builder: _destination),
          if (router.showSplash) Positioned.fill(child: SplashScreen(onDone: () => router.setSplash(false))),
          if (!store.isLive) const _GalleryTab(),
          const Positioned.fill(child: LiveNotificationBanner()),
          // 6 Dec (Aman): no connection: the app keeps what it last loaded; a calm notice.
          if (store.isLive && store.liveOffline) const _OfflinePill(),
        ],
      ),
    );
  }
}

/// Small "Screens" tab on the left edge in demo mode that opens the screen gallery.
class _GalleryTab extends StatelessWidget {
  const _GalleryTab();
  @override
  Widget build(BuildContext context) {
    final router = context.router;
    return Positioned(
      left: 0,
      top: MediaQuery.sizeOf(context).height * 0.42,
      child: Pressable(
        label: 'Screens gallery',
        onTap: () {
          router.setSplash(false);
          if (!router.isAt(N.gallery)) router.go(N.gallery);
        },
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
          decoration: BoxDecoration(
            color: WColor.inverse.withValues(alpha: 0.72),
            borderRadius: const BorderRadius.horizontal(right: Radius.circular(12)),
          ),
          child: Text(
            'Screens',
            style: wStyle(WType.small, weight: semibold, size: 11, color: WColor.white),
          ),
        ),
      ),
    );
  }
}

Widget _destination(R r) {
  // Live data uses the same designed screens; a route with an id opens that booking.
  if (r.id != null && {N.booked, N.live, N.photoCompare, N.rate, N.reportProblem, N.problemPhotos, N.disputeStatus, N.refund}.contains(r.n)) {
    return _OpenOrder(id: r.id!, child: _screen(r));
  }
  return _screen(r);
}

/// Points the store at one booking (a notification or push opens it by id).
class _OpenOrder extends StatefulWidget {
  const _OpenOrder({required this.id, required this.child});
  final String id;
  final Widget child;
  @override
  State<_OpenOrder> createState() => _OpenOrderState();
}

class _OpenOrderState extends State<_OpenOrder> {
  @override
  void initState() {
    super.initState();
    final store = context.store;
    if (store.currentOrderId != widget.id) WidgetsBinding.instance.addPostFrameCallback((_) => store.set(() => store.currentOrderId = widget.id));
  }

  @override
  Widget build(BuildContext context) {
    final store=context.store;
    if(store.currentOrderId!=widget.id && isTopScreen(context))WidgetsBinding.instance.addPostFrameCallback((_){if(mounted&&isTopScreen(context))store.set(()=>store.currentOrderId=widget.id);});
    return store.currentOrderId==widget.id?widget.child:const SizedBox.shrink();
  }
}

Widget _screen(R r) {
  return switch (r.n) {
    N.welcome => const WelcomeScreen(),
    N.vehicleType => VehicleTypeScreen(large: r.large),
    N.washType => const WashStepScreen(),
    N.vehicleNumber => const VehicleNumberScreen(),
    N.photos => const PhotosScreen(),
    N.camera => CameraScreen(angle: r.angle!, forceDenied: r.denied),
    N.location => LocationScreen(forceOff: r.off),
    N.addressSearch => AddressSearchScreen(savedOnly:r.savedOnly),
    N.manualAddress => const ManualAddressScreen(),
    N.floorSlot => const FloorSlotScreen(),
    N.entryNotes => const EntryNotesScreen(),
    N.timeSlot => const TimeStepScreen(),
    N.review => const ReviewScreen(),
    N.login => LoginScreen(showError: r.error),
    N.otp => OtpScreen(start: r.otp),
    N.name => const NameScreen(),
    N.paying => PayingScreen(initial: r.pay),
    N.coupons => const CouponsScreen(),
    N.booked => const ViewingOrder(child: BookedScreen()),
    N.whatsApp => const WhatsAppScreen(),
    N.notifyAsk => const NotifyAskScreen(),
    N.notifyFirst => const NotifyFirstScreen(),
    N.live => const LiveOrderScreen(),
    N.photoCompare => const PhotoCompareScreen(),
    N.rate => const RateScreen(),
    N.reportProblem => ReportProblemScreen(orderId: r.id),
    N.problemPhotos => ProblemPhotosScreen(kind: r.kind!, orderId: r.id),
    N.disputeStatus => const DisputeStatusScreen(),
    N.refund => const RefundScreen(),
    N.bookingDetail => BookingDetailScreen(orderId: r.id!),
    N.repeatBooking => RepeatScreen(id: r.id!),
    N.repeatPhotos => const RepeatPhotosScreen(),
    N.purchaseTime => const PlanTimeStepScreen(),
    N.purchaseConfirmation => const PlanConfirmationStepScreen(),
    N.planDetails => const PlanDetailsStepScreen(),
    N.referrals => const CustomerReferralsScreen(),
    N.referralJoin => const CustomerReferralJoinScreen(),
    N.referralScenarios => const CustomerReferralScenariosScreen(),
    N.recovery => const CustomerRecoveryScreen(),
    N.recoveryScenarios => const CustomerRecoveryScenariosScreen(),
    N.vehiclePick => const VehiclePickScreen(),
    N.vehicleEdit => VehicleEditScreen(id: r.id!),
    N.vehicleDetail => VehicleDetailScreen(id: r.id!),
    N.vehicleCheck => const VehicleCheckScreen(),
    N.careRoutine => const CareRoutineScreen(),
    N.help => const HelpScreen(),
    N.helpCaptain => HelpCaptainScreen(topic: r.topic!),
    N.helpEmergency => const EmergencyHelpScreen(),
    N.changePhone => const ChangePhoneScreen(),
    N.notifications => const NotificationsScreen(),
    N.refundUPI => RefundUPIScreen(orderId: r.id),
    N.notificationSettings => const NotificationSettingsScreen(),
    N.offline => const OfflineScreen(),
    N.serverError => const ServerErrorScreen(),
    N.sessionExpired => const SessionExpiredScreen(),
    N.gallery => const GalleryScreen(),
  };
}


class _OfflinePill extends StatelessWidget {
  const _OfflinePill();
  @override
  Widget build(BuildContext context) => Positioned(
        left: 0,
        right: 0,
        bottom: MediaQuery.paddingOf(context).bottom + 96,
        child: IgnorePointer(
          child: Center(
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
              decoration: ShapeDecoration(color: WColor.heading.withValues(alpha: 0.92), shape: const StadiumBorder()),
              child: const Row(mainAxisSize: MainAxisSize.min, children: [
                WIconView(WIcon.wifiOff, size: 15, color: WColor.white),
                SizedBox(width: 8),
                WText('Offline · showing your last update', WType.small, color: WColor.white, weight: semibold),
              ]),
            ),
          ),
        ),
      );
}
