// The wash itself: owner's note, face check, before photos, camera, washing, after photos,
// photo check, sending and done. Ported from apps/ios/Captain/Screens/WashScreens.swift
// and OwnerNoteScreens.swift.

import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:washkrew_ui/washkrew_ui.dart';
import 'package:washkrew_firebase/washkrew_firebase.dart';

import '../data/store.dart';
import '../data/evidence_uploads.dart';
import '../features/payroll_mode.dart';
import 'parts.dart';

/// Before · Wash · After progress for a job.
class WashStageBar extends StatelessWidget {
  const WashStageBar({super.key, required this.stage});

  /// 0 before, 1 wash, 2 after
  final int stage;
  @override
  Widget build(BuildContext context) {
    final store = context.store;
    return WSegmentBar(
      filled: stage + 1,
      total: 3,
      labels: [store.t('Before', 'पहले', 'ముందు'), store.t('Wash', 'धुलाई', 'వాష్'), store.t('After', 'बाद में', 'తర్వాత')],
      greenUpTo: stage,
    );
  }
}

// MARK: W26n Owner's note (must listen once, right after "I'm at the vehicle")

class OwnerNoteScreen extends StatefulWidget {
  const OwnerNoteScreen({super.key});
  @override
  State<OwnerNoteScreen> createState() => _OwnerNoteScreenState();
}

class _OwnerNoteScreenState extends State<OwnerNoteScreen> {
  final player = NotePlayer.shared;

  @override
  void initState() {
    super.initState();
    // Auto-play only the first time, and only while this screen is really on top.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final store = context.store;
      if(store.isLive){
        ()async{try{await loadOwnerRecording(store,player);if(mounted&&context.router.isAt(N.ownerNote)&&!store.ownerNoteHeard)player.play(store.lang);}catch(e){if(mounted)store.set(()=>store.toast=backendError(e));}}();
        return;
      }
      if (store.ownerNoteHeard) return;
      player.reset();
      Future.delayed(const Duration(milliseconds: 400), () {
        if (!mounted || !context.router.isAt(N.ownerNote) || store.ownerNoteHeard || player.playing) return;
        player.play(store.lang);
      });
    });
  }

  @override
  void dispose() {
    if (player.playing) player.stop();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final store = context.store, router = context.router;
    const bars = [10.0, 18, 28, 14, 22, 34, 16, 26, 12, 30, 20, 24];
    return ListenableBuilder(
      listenable: player,
      builder: (context, _) => WScreen(
        gutter: WSpace.gutterCaptain,
        scrolls: false,
        header: WHeader(title: store.t('Owner’s note', 'मालिक का संदेश', 'యజమాని నోట్')),
        footer: WFooter(
          // 8 Dec 2026 (Aman): lenient. Continue works without listening to the end, and the
          // selfie check is gone, so the before photos come next.
          child: WButton(store.t('Continue', 'आगे बढ़ें', 'కొనసాగించండి'), size: ButtonSize.captain, onTap: () async {
            if(store.isLive){try{await store.liveProgress('noteHeard');}catch(_){return;}if(!context.mounted)return;}
            player.stop();
            store.set(() => store.ownerNoteHeard = true);
            router.go(store.lenientSteps ? N.beforePhotos : N.faceCheck);
          }),
        ),
        children: [
          const Spacer(),
          WText(store.t('Listen before you start', 'शुरू करने से पहले सुनें', 'మొదలుపెట్టే ముందు వినండి'), WType.section, weight: semibold, size: 22, align: TextAlign.center),
          const SizedBox(height: 18),
          WText('${store.current.owner} · ${store.current.society}', WType.body, align: TextAlign.center),
          const SizedBox(height: 18),
          // Big play / pause with a moving sound wave.
          Pulse(
            active: player.playing,
            duration: const Duration(milliseconds: 500),
            builder: (c, t) => Column(children: [
              Pressable(
                label: player.playing ? 'Pause' : 'Play owner’s note',
                onTap: () => player.playing ? player.stop() : player.play(store.lang),
                child: SizedBox(
                  width: 206,
                  height: 206,
                  child: Stack(alignment: Alignment.center, children: [
                    Transform.scale(scale: player.playing ? 1 + 0.08 * t : 1, child: Container(width: 190, height: 190, decoration: const BoxDecoration(color: WColor.primaryTint, shape: BoxShape.circle))),
                    Container(width: 124, height: 124, decoration: const BoxDecoration(color: WColor.primary, shape: BoxShape.circle)),
                    if(player.real?.video!=null)SizedBox(width:124,height:124,child:ClipOval(child:ClipVideoSurface(player.real!))),
                    WIconView(player.playing ? WIcon.pause : (player.finishedOnce ? WIcon.replay : WIcon.play), size: 44, color: WColor.white),
                  ]),
                ),
              ),
              const SizedBox(height: 18),
              SizedBox(
                height: 36,
                child: Row(mainAxisAlignment: MainAxisAlignment.center, children: [
                  for (var i = 0; i < 24; i++)
                    Container(
                      width: 5,
                      height: player.playing ? bars[i % 12] * (0.6 + 0.4 * t) : bars[i % 12] * 0.6,
                      margin: const EdgeInsets.symmetric(horizontal: 2),
                      decoration: ShapeDecoration(color: i / 24 < player.progress ? WColor.primary : WColor.border, shape: const StadiumBorder()),
                    ),
                ]),
              ),
            ]),
          ),
          const SizedBox(height: 18),
          WText(
            player.finishedOnce
                ? store.t('Done. You can play it again anytime from the side button.', 'हो गया। साइड बटन से कभी भी फिर सुन सकते हैं।', 'అయింది. పక్క బటన్ నుండి ఎప్పుడైనా మళ్ళీ వినవచ్చు.')
                : store.t('Listen till the end to continue.', 'आगे बढ़ने के लिए पूरा सुनें।', 'కొనసాగడానికి పూర్తిగా వినండి.'),
            WType.caption,
            align: TextAlign.center,
          ),
          const Spacer(),
        ],
      ),
    );
  }
}

// MARK: W30 Quick face check

class FaceCheckScreen extends StatefulWidget {
  const FaceCheckScreen({super.key});
  @override
  State<FaceCheckScreen> createState() => _FaceCheckScreenState();
}

class _FaceCheckScreenState extends State<FaceCheckScreen> {
  bool checking = false;

  @override
  Widget build(BuildContext context) {
    final store = context.store, router = context.router;
    final destination=store.isLive?store.workDestination(store.current.id):null;
    if(store.isLive&&!checking&&destination!=null&&destination!=N.faceCheck&&router.isAt(N.faceCheck)){
      WidgetsBinding.instance.addPostFrameCallback((_){if(mounted&&!checking&&router.isAt(N.faceCheck))store.resumeWork(router,orderId:store.current.id);});
    }
    return WScreen(
      gutter: WSpace.gutterCaptain,
      scrolls: false,
      header: WHeader(title: store.t('Quick check', 'जल्दी जाँच', 'త్వరిత తనిఖీ')),
      footer: WFooter(
        child: WButton(store.t('Open camera', 'कैमरा खोलें', 'కెమెరా తెరవండి'), icon: WIcon.camera, size: ButtonSize.captain, loading: checking, onTap: () async {
          if(checking)return;
          if(store.isLive&&store.workDestination(store.current.id)!=N.faceCheck){
            if(!store.resumeWork(router,orderId:store.current.id))store.set(()=>store.toast='Your saved job is still loading. Try again in a moment.');
            return;
          }
          final jobId=store.current.id;
          setState(() => checking = true);
          // 6 Dec (Aman): the selfie is only saved as a record of who did the wash; no
          // face check or review. It is kept on the phone and sent in the background, so
          // the Captain goes straight on, even offline.
          if (store.isLive) {
            try {
              final image=await Device.pickImage(camera:true,front:true);
              if(image==null){if(mounted)setState(()=>checking=false);return;}
              store.queueIdentity(image);
            }catch(e){store.set(()=>store.toast=e is MediaAccessException?e.message:backendError(e));if(mounted)setState(()=>checking=false);return;}
          } else {
            await sleepMs(1200);
          }
          if (!mounted) return;
          if(store.isLive&&store.current.id!=jobId){setState(()=>checking=false);return;}
          setState(() => checking = false);
          router.replace(const [R(N.goToVehicle), R(N.beforePhotos)]);
        }),
      ),
      children: [
        Expanded(
          child: WFullState(
            icon: WIcon.face,
            captain: true,
            spinning: checking,
            title: store.t('Show your face', 'अपना चेहरा दिखाएं', 'మీ ముఖం చూపించండి'),
          ),
        ),
      ],
    );
  }
}

// MARK: W31 Before photos · W35 After photos

class JobPhotosScreen extends StatefulWidget {
  const JobPhotosScreen({super.key, this.after = false});
  final bool after;
  @override State<JobPhotosScreen> createState()=>_JobPhotosScreenState();
}
class _JobPhotosScreenState extends State<JobPhotosScreen> {
  bool busy=false;
  bool get after=>widget.after;

  Future<void> _send({required bool checkAi}) async {
    if(busy)return;
    final store=context.store,router=context.router;
    setState(()=>busy=true);
    try{
      if(store.isLive){
        try{
          // 6 Dec (Aman): offline (or photos still sending), the check and the send run
          // in the background; the Captain moves on.
          if(checkAi&&(store.offline||store.syncPending)){await store.liveProgress('finish',checkFirst:true);if(mounted)router.go(N.uploading);return;}
          if(checkAi){
            final issues=await store.liveCheckPhotos(aiAllowed:true);
            if(!mounted)return;
            if(issues.isNotEmpty){router.go(N.aiCheck);return;}
          }
          await store.liveProgress('finish',skipPhotoAi:!checkAi);
        }catch(_){return;}
        if(mounted)router.go(N.uploading);
      }else{router.go(store.aiFlag?N.aiCheck:N.uploading);}
    }finally{if(mounted)setState(()=>busy=false);}
  }

  @override
  Widget build(BuildContext context) {
    final store = context.store, router = context.router;
    final done = after ? store.afterDone : store.beforeDone;
    Widget slot(int i) => done.contains(i)
        ? WPhotoSlot(label: sideName(store, i), state: switch(store.evidenceSendState(after,i)){EvidenceSendState.uploading=>PhotoState.uploading,EvidenceSendState.failed=>PhotoState.failed,_=>PhotoState.done}, onTap:store.evidenceSendState(after,i)==EvidenceSendState.failed?()async{try{await store.retryEvidence(after,i);}catch(_){}}:null, tag: after ? store.t('After', 'बाद', 'తర్వాత') : store.t('Before', 'पहले', 'ముందు'), tagTone: after ? Tone.ok : Tone.mute, height: 112, image: store.shots['${after ? 'after' : 'before'}_$i'])
        : Pressable(
            onTap: () => router.push(R(N.camera, flag: after, index: i)),
            child: DashedBorder(
              child: SizedBox(
                height: 136,
                width: double.infinity,
                child: Column(mainAxisAlignment: MainAxisAlignment.center, children: [
                  const WIconView(WIcon.camera, size: 24, color: WColor.primaryStrong),
                  const SizedBox(height: 8),
                  WText(sideName(store, i), WType.title, color: WColor.primaryStrong, size: 17),
                ]),
              ),
            ),
          );
    return WScreen(
      gutter: WSpace.gutterCaptain,
      header: WHeader(title: store.current.plate),
      footer: WFooter(
        child: after
            // 6 Dec (Aman): one button. The photos go straight to the owner; the Captain
            // doesn't choose (or need to know) whether any automatic check runs.
            ? WButton(store.t('Submit photos','फ़ोटो जमा करें','ఫోటోలు సమర్పించండి'),size:ButtonSize.captain,loading:busy,enabled:done.length==4&&!busy,onTap:()=>_send(checkAi:!store.isLive))
            : WButton(store.t('Next', 'आगे', 'తదుపరి'), size: ButtonSize.captain, loading:busy, enabled: done.length == 4&&!busy, onTap: () async {
                if(busy)return;
                setState(()=>busy=true);
                try{
                if (store.isLive && store.liveOrder(store.current.id)?['status'] != 'washing') {
                  try {
                    await store.liveProgress('start');
                  } catch (_) {
                    return;
                  }
                }
                if(mounted)router.go(N.washing);
                }finally{if(mounted)setState(()=>busy=false);}
              }),
      ),
      children: [
        Padding(padding: const EdgeInsets.only(top: 4), child: WashStageBar(stage: after ? 2 : 0)),
        const SizedBox(height: 18),
        Row(children: [
          Expanded(child: WTitle(after ? store.t('After photos', 'बाद की फ़ोटो', 'తర్వాతి ఫోటోలు') : store.t('Before photos', 'पहले की फ़ोटो', 'ముందు ఫోటోలు'))),
          const SizedBox(width: 6),
          const OwnerNoteButton(),
        ]),
        WBody(after ? store.t('Same 4 sides as before.', 'पहले जैसी ही 4 तरफ़।', 'ముందు లాగే 4 వైపులు.') : store.t('4 sides. Same as the outline.', '4 तरफ़। आउटलाइन जैसा।', '4 వైపులు. అవుట్‌లైన్ లాగే.'), top: 4, bottom: 16),
        for (final row in [
          [0, 1],
          [2, 3],
        ]) ...[
          Row(crossAxisAlignment: CrossAxisAlignment.start, children: [Expanded(child: slot(row[0])), const SizedBox(width: 14), Expanded(child: slot(row[1]))]),
          const SizedBox(height: 14),
        ],
      ],
    );
  }
}

// MARK: W32 Camera (in-app, time and location stamped)

class JobCameraScreen extends StatefulWidget {
  const JobCameraScreen({super.key, required this.after, required this.side, this.cameraController});
  final bool after;
  final int side;
  final WCameraController? cameraController;
  @override State<JobCameraScreen> createState()=>_JobCameraScreenState();
}
class _JobCameraScreenState extends State<JobCameraScreen> with WidgetsBindingObserver {
  bool _busy=false;
  bool _visible=false;
  Uint8List? _captured;
  late final camera=widget.cameraController??WCameraController();
  @override void initState(){super.initState();WidgetsBinding.instance.addObserver(this);camera.addListener(_cameraChanged);}
  void _cameraChanged(){if(mounted)setState((){});}
  void _appear(){_visible=true;if(context.store.isLive&&Device.appIsActive)camera.start();}
  void _disappear(){_visible=false;camera.stop();}
  @override void didChangeAppLifecycleState(AppLifecycleState state){if(state==AppLifecycleState.resumed){if(_visible&&isTopScreen(context)&&!_busy&&context.store.isLive)camera.start();}else if(state==AppLifecycleState.inactive||state==AppLifecycleState.paused){camera.stop();}}
  @override void dispose(){WidgetsBinding.instance.removeObserver(this);camera.removeListener(_cameraChanged);camera.dispose();super.dispose();}
  bool get after=>widget.after;
  late int _side=widget.side;
  int get side=>_side;

  Future<void> _shoot(BuildContext context) async {
    if(_busy)return;
    final store = context.store, router = context.router;
    if(store.isLive&&!camera.ready){
      if(camera.denied){store.set(()=>store.toast='Allow Camera access in Settings, then return here.');Device.openSettings();}
      else{camera.start();}
      return;
    }
    setState(()=>_busy=true);
    try{
    if (store.isLive) {
      // The existing panel is the viewfinder; its shutter captures this side.
      Uint8List? bytes;
      try {
        bytes = await camera.capture();
      } catch (e) {
        store.set(() => store.toast = e is MediaAccessException ? e.message : backendError(e));
        return;
      }
      if (bytes == null) return;
      if(!mounted)return;
      setState(()=>_captured=bytes);
      // 8 Dec 2026 (Aman): lenient photos. A dark or unclear photo is kept with a gentle
      // tip instead of being refused, so the Captain can keep going.
      final issue=await checkPhotoQuality(bytes);
      if(issue!=null&&!store.lenientSteps){
        if(!context.mounted)return;
        if(issue==PhotoIssue.tooDark){store.shots['rejected']=bytes;_visible=false;router.swapTop(R(N.photoDark,flag:after,index:side));}
        else{store.set(()=>store.toast=photoIssueMessage(issue));}
        return;
      }
      if(issue==PhotoIssue.unreadable){if(context.mounted)store.set(()=>store.toast=photoIssueMessage(PhotoIssue.unreadable));return;}
      if(issue!=null&&context.mounted){
        store.set(()=>store.toast=issue==PhotoIssue.tooDark
          ?store.t('Photo saved. Tip: use the flash next time.','फ़ोटो सेव हुई। अगली बार फ़्लैश चालू करें।','ఫోటో సేవ్ అయింది. తర్వాత ఫ్లాష్ వాడండి.')
          :store.t('Photo saved. Tip: keep the whole side in the frame.','फ़ोटो सेव हुई। पूरी साइड फ़्रेम में रखें।','ఫోటో సేవ్ అయింది. పూర్తి వైపు ఫ్రేమ్‌లో ఉంచండి.'));
      }
      store.queueEvidence(after:after,side:side,bytes:bytes);
    }
    if (!context.mounted) return;
    if (!store.isLive && store.darkPhoto && side == 2 && !after) {
      store.set(() => store.darkPhoto = false);
      router.swapTop(const R(N.photoDark,index:2));
      return;
    }
    store.set(() => (after ? store.afterDone : store.beforeDone).add(side));
    final done = after ? store.afterDone : store.beforeDone;
    final next = [0, 1, 2, 3].where((i) => !done.contains(i)).firstOrNull;
    if (next != null) {
      if(store.isLive){setState(()=>_side=next);}else{_visible=false;router.swapTop(R(N.camera, flag: after, index: next));}
    } else {
      _visible=false;
      router.pop();
    }
    }catch(e){store.set(()=>store.toast=backendError(e));}finally{if(mounted){setState((){_busy=false;_captured=null;});if(_visible&&isTopScreen(context)&&context.store.isLive&&!camera.ready)camera.start();}}
  }

  @override
  Widget build(BuildContext context) {
    final store = context.store, router = context.router;
    final pad = MediaQuery.paddingOf(context);
    final sideView = side >= 2;
    final starting=store.isLive&&!camera.ready&&!camera.denied&&!camera.failed&&!_busy;
    return OnAppear(onAppear:_appear,onDisappear:_disappear,child:Material(
      color: WColor.camera,
      child: Padding(
        padding: EdgeInsets.only(top: pad.top, bottom: pad.bottom),
        child: Column(children: [
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 8),
            child: Row(children: [
              Pressable(label: store.t('Close', 'बंद करें', 'మూసివేయండి'), onTap: router.pop, child: const SizedBox(width: 48, height: 48, child: Center(child: WIconView(WIcon.close, size: 18, color: Colors.white54)))),
              Expanded(child: WText(sideName(store, side) + (sideView ? store.t(' side', '', '') : ''), WType.section, color: WColor.white, weight: semibold, align: TextAlign.center)),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                decoration: const ShapeDecoration(color: WColor.primaryTint, shape: StadiumBorder()),
                child: WText('${side + 1} ${store.t('of', '/', '/')} 4', WType.label, color: WColor.primaryStrong),
              ),
            ]),
          ),
          Expanded(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(12, 6, 12, 0),
              child: Container(
                clipBehavior:Clip.antiAlias,
                decoration: BoxDecoration(color: WColor.cameraPanel, borderRadius: BorderRadius.circular(16)),
                child: Stack(children: [
                  if(store.isLive)Positioned.fill(child:_captured!=null?Image.memory(_captured!,fit:BoxFit.cover):WCameraPreview(camera)),
                  // Dotted guide matches the side: front and back views, or the side profile.
                  Center(child: CustomPaint(size: sideView ? const Size(270, 100) : const Size(240, 180), painter: CarShapePainter(side, dashed: true))),
                  Positioned(top: 12, left: 12, child: WBadge(store.t('At the vehicle', 'गाड़ी के पास', 'వాహనం దగ్గర'), tone: Tone.ok, icon: WIcon.location)),
                  Positioned(bottom:16,left:12,right:12,child:IgnorePointer(child:WText('${after?store.t('After wash','धुलाई के बाद','వాష్ తర్వాత'):store.t('Before wash','धुलाई से पहले','వాష్ ముందు')} · ${sideName(store,side)} · ${side+1}/4',WType.title,color:WColor.white,align:TextAlign.center))),
                ]),
              ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 22),
            child: Row(children: [
              const SizedBox(width: 60, child: Center(child: WIconView(WIcon.flash, size: 20, color: Colors.white38))),
              const Spacer(),
              Pressable(
                label: 'Take photo',
                enabled:!_busy&&!starting,
                onTap: () => _shoot(context),
                child: Container(
                  width: 84,
                  height: 84,
                  decoration: BoxDecoration(shape: BoxShape.circle, border: Border.all(color: WColor.white, width: 5)),
                  alignment: Alignment.center,
                  child: Container(width: 66, height: 66, decoration: const BoxDecoration(color: WColor.white, shape: BoxShape.circle),child:_busy||starting?const Padding(padding:EdgeInsets.all(19),child:CircularProgressIndicator(strokeWidth:3)):null),
                ),
              ),
              const Spacer(),
              const SizedBox(width: 60),
            ]),
          ),
        ]),
      ),
    ));
  }
}

// MARK: W33 Photo too dark

class PhotoDarkScreen extends StatelessWidget {
  const PhotoDarkScreen({super.key,this.side=2,this.after=false});
  final int side;
  final bool after;
  @override
  Widget build(BuildContext context) {
    final store = context.store, router = context.router;
    return WScreen(
      gutter: WSpace.gutterCaptain,
      header: WHeader(title: sideName(store, side) + store.t(' side', '', '')),
      footer: WFooter(child: WButton(store.t('Take again', 'फिर से लें', 'మళ్ళీ తీయండి'), icon: WIcon.camera, size: ButtonSize.captain, onTap: () => router.swapTop(R(N.camera, flag:after,index:side)))),
      children: [
        const SizedBox(height: 8),
        Container(
          height: 216,
          decoration: BoxDecoration(color: const Color(0xFF2A3646), borderRadius: BorderRadius.circular(14), border: Border.all(color: WColor.destructive, width: 3)),
          child: Stack(children: [
            if(store.isLive&&store.shots['rejected']!=null)Positioned.fill(child:Image.memory(store.shots['rejected']!,fit:BoxFit.contain))else const Center(child: WIconView(WIcon.car, size: 44, color: Colors.white38)),
            Positioned(top: 12, left: 12, child: WBadge(store.t('Too dark', 'बहुत अंधेरा', 'చాలా చీకటి'), tone: Tone.error, icon: WIcon.sun)),
          ]),
        ),
        WTitle(store.t('Photo is too dark', 'फ़ोटो बहुत अंधेरी है', 'ఫోటో చాలా చీకటిగా ఉంది'), top: 22),
        WBody(store.t('Turn on flash or move your phone light closer.', 'फ़्लैश चालू करें या फ़ोन की लाइट पास लाएं।', 'ఫ్లాష్ ఆన్ చేయండి లేదా ఫోన్ లైట్ దగ్గరగా తీసుకురండి.'), top: 6),
      ],
    );
  }
}

// MARK: W34 Washing (W34b late)

class WashingScreen extends StatefulWidget {
  const WashingScreen({super.key});
  @override
  State<WashingScreen> createState() => _WashingScreenState();
}

class _WashingScreenState extends State<WashingScreen> {
  int seconds = 14 * 60 + 32;
  final done = <int>{};
  late final Timer _timer;

  @override
  void initState() {
    super.initState();
    _timer = Timer.periodic(const Duration(seconds: 1), (_) {
      if(context.store.isLive){setState((){});return;}
      if (seconds > 0 && !context.store.lateWash) setState(() => seconds--);
    });
  }

  @override
  void dispose() {
    _timer.cancel();
    super.dispose();
  }

  Widget _step(int i, WIcon icon, String title) {
    final on = done.contains(i);
    return Expanded(
      child: Pressable(
        onTap: () => setState(() => on ? done.remove(i) : done.add(i)),
        child: Container(
          height: 112,
          decoration: BoxDecoration(color: on ? WColor.successTint : WColor.canvas, borderRadius: BorderRadius.circular(16)),
          child: Column(mainAxisAlignment: MainAxisAlignment.center, children: [
            Container(width: 56, height: 56, decoration: BoxDecoration(color: on ? WColor.success : WColor.primaryTint, shape: BoxShape.circle), alignment: Alignment.center, child: WIconView(on ? WIcon.check : icon, size: 22, color: on ? WColor.onSuccess : WColor.primaryStrong)),
            const SizedBox(height: 10),
            WText(title, WType.title, size: 16.5),
          ]),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final store = context.store, router = context.router;
    final end=store.liveOrder(store.current.id)?['slotEnd']?.toDate() as DateTime?;
    final remaining=end?.difference(DateTime.now()).inSeconds;
    final late = store.isLive?(remaining??0)<0:store.lateWash;
    return WScreen(
      gutter: WSpace.gutterCaptain,
      header: WHeader(title: store.current.plate),
      footer: WFooter(child: WButton(store.t('Done washing', 'धुलाई पूरी', 'వాష్ పూర్తైంది'), size: ButtonSize.captain, onTap: () => router.go(N.afterPhotos))),
      children: [
        const Padding(padding: EdgeInsets.only(top: 4), child: WashStageBar(stage: 1)),
        const Padding(padding: EdgeInsets.only(top: 12), child: Align(alignment: Alignment.centerRight, child: OwnerNoteButton())),
        Padding(
          padding: const EdgeInsets.only(top: 20, bottom: 22),
          child: Column(children: [
            WText(store.isLive?'${late?'Window ended':'Finish by'} ${end==null?'—':Fmt.time(end)}':late ? store.t('Should have finished 8:55 AM', '8:55 AM तक ख़त्म होना था', '8:55 AM కి పూర్తవ్వాలి') : store.t('Finish by 8:55 AM', '8:55 AM तक ख़त्म करें', '8:55 AM లోపు పూర్తి చేయండి'), WType.body, size: 16),
            const SizedBox(height: 8),
            WText(store.isLive?'${late?'+':''}${Fmt.clock((remaining??0).abs())}':late ? '+6:10' : Fmt.clock(seconds), WType.hugeMoney, weight: bold, size: 64, mono: true, color: late ? WColor.destructive : WColor.heading),
            const SizedBox(height: 8),
            late ? WBadge(store.isLive?'Window ended':store.t('−₹6 so far', 'अब तक −₹6', 'ఇప్పటి వరకు −₹6'), tone: Tone.error, icon: WIcon.clock) : WBadge(store.t('On time', 'समय पर', 'సమయానికి'), tone: Tone.ok, icon: WIcon.check),
          ]),
        ),
        WhatsAppPhotoCard(orderId: store.current.id, stage: 'before'),
        Padding(padding: const EdgeInsets.only(bottom: 22), child: BookingVisual(job: store.current)),
        if (late && store.latePenalties)
          WBanner(tone: Tone.wait, icon: WIcon.info, text: store.t('−₹1 for each late minute. Max ₹35 on this job.', 'हर लेट मिनट पर −₹1। इस काम पर ज़्यादा से ज़्यादा ₹35।', 'ప్రతి ఆలస్య నిమిషానికి −₹1. ఈ పనికి గరిష్టం ₹35.'))
        else ...[
          Padding(padding: const EdgeInsets.only(bottom: 8), child: WText(store.t('Steps', 'कदम', 'దశలు'), WType.label)),
          Padding(
            padding: const EdgeInsets.only(bottom: 20),
            child: Row(children: [
              store.current.wash.water ? _step(0, WIcon.bucket, store.t('Water', 'पानी', 'నీళ్ళు')) : _step(0, WIcon.wipe, store.t('Dust', 'धूल झाड़ें', 'దుమ్ము దులపండి')),
              const SizedBox(width: 10),
              _step(1, WIcon.wipe, store.t('Wipe', 'पोंछें', 'తుడవండి')),
              const SizedBox(width: 10),
              _step(2, WIcon.sparkle, store.t('Dry', 'सुखाएं', 'ఆరబెట్టండి')),
            ]),
          ),
        ],
      ],
    );
  }
}

// MARK: W36 AI photo check

class AiCheckScreen extends StatefulWidget {
  const AiCheckScreen({super.key});
  @override State<AiCheckScreen> createState()=>_AiCheckScreenState();
}
class _AiCheckScreenState extends State<AiCheckScreen>{
  bool sending=false;
  @override
  Widget build(BuildContext context) {
    final store = context.store, router = context.router;
    return WScreen(
      gutter: WSpace.gutterCaptain,
      header: WHeader(title: store.t('Photo check', 'फ़ोटो जाँच', 'ఫోటో తనిఖీ')),
      footer: Container(
        color: WColor.white,
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          WFooter(
            child: WButton(store.isLive?'Retake photo':store.t('Wipe and retake', 'पोंछें और फिर लें', 'తుడిచి మళ్ళీ తీయండి'), icon: WIcon.camera, size: ButtonSize.captain, enabled:!sending, onTap: () {
              store.set(() {
                store.aiFlag = false;
                store.afterDone.remove(store.isLive?store.photoReviewSide:2);
              });
              if(store.isLive){router.replace([const R(N.goToVehicle),const R(N.afterPhotos),R(N.camera,flag:true,index:store.photoReviewSide)]);}else{router.swapTop(const R(N.camera, flag: true, index: 2));}
            }),
          ),
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: WLink(sending?'Sending photos…':store.t('It’s clean, send anyway', 'साफ़ है, फिर भी भेजें', 'శుభ్రంగా ఉంది, అయినా పంపండి'), onTap:sending?null:() async {setState(()=>sending=true);try{if(store.isLive){try{await store.liveProgress('finish',acknowledgePhotoIssues:true,skipPhotoAi:true);}catch(_){return;}}if(mounted)router.swapTop(const R(N.uploading));}finally{if(mounted)setState(()=>sending=false);}}),
          ),
        ]),
      ),
      children: [
        const SizedBox(height: 8),
        Container(
          height: 198,
          decoration: BoxDecoration(color: const Color(0xFF33445C), borderRadius: BorderRadius.circular(16)),
          child: Stack(children: [
            if(store.isLive&&store.shots['after_${store.photoReviewSide}']!=null)Positioned.fill(child:Image.memory(store.shots['after_${store.photoReviewSide}']!,fit:BoxFit.contain))else Center(
              child: Row(mainAxisSize: MainAxisSize.min, children: [
                const WIconView(WIcon.car, size: 46, color: Colors.white54),
                Transform.translate(offset: const Offset(-6, 0), child: Container(width: 62, height: 62, decoration: BoxDecoration(shape: BoxShape.circle, border: Border.all(color: WColor.star, width: 3)))),
              ]),
            ),
            Positioned(top: 12, left: 12, child: WBadge(store.isLive?sideName(store,store.photoReviewSide):store.t('Left mirror', 'बायाँ शीशा', 'ఎడమ అద్దం'), tone: Tone.wait, icon: WIcon.eye)),
          ]),
        ),
        WTitle(store.isLive?(store.liveOrder(store.current.id)?['photoReview']?['status']=='unavailable'?'Automatic check unavailable':'Review this photo'):store.t('Left mirror looks dusty', 'बायाँ शीशा धूल भरा लग रहा है', 'ఎడమ అద్దం దుమ్ముగా ఉంది'), top: 22),
        WBody(store.isLive?(store.photoReviewIssues.firstOrNull?['reason'] as String? ?? 'Review the photos before sending.'):store.t('Wipe it once more and take the left photo again.', 'एक बार और पोंछें और बाईं फ़ोटो फिर से लें।', 'మళ్ళీ ఒకసారి తుడిచి ఎడమ ఫోటో మళ్ళీ తీయండి.'), top: 6),
      ],
    );
  }
}

// MARK: W37 Sending photos

class UploadingScreen extends StatefulWidget {
  const UploadingScreen({super.key});
  @override
  State<UploadingScreen> createState() => _UploadingScreenState();
}

class _UploadingScreenState extends State<UploadingScreen> {
  late var progress = context.store.isLive ? [1.0, 1.0, 1.0, 1.0] : [1.0, 1.0, 0.5, 0.55];

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_){
      if(!mounted||context.store.isLive)return;
    () async {
      for (var i = 0; i < 20; i++) {
        await sleepMs(250);
        if (!mounted) return;
        setState(() => progress = [for (final p in progress) (p + 0.05).clamp(0, 1).toDouble()]);
      }
    }();
    });
  }

  @override
  Widget build(BuildContext context) {
    final store = context.store, router = context.router;
    // 6 Dec: live photos show their real sending state; they keep sending in the background.
    bool sending(int i) => store.isLive ? store.evidenceSendState(true, i) == EvidenceSendState.uploading : progress[i] < 1;
    Widget slot(int i) => WPhotoSlot(label: sideName(store, i), state: sending(i) ? PhotoState.uploading : PhotoState.done, tag: store.t('After', 'बाद', 'తర్వాత'), tagTone: Tone.ok, height: 112, image: store.shots['after_$i']);
    return WScreen(
      gutter: WSpace.gutterCaptain,
      header: WHeader(title: store.t('Sending photos', 'फ़ोटो भेज रहे हैं', 'ఫోటోలు పంపుతోంది'), back: false),
      footer: WFooter(child: WButton(store.t('Next job', 'अगला काम', 'తదుపరి పని'), size: ButtonSize.captain, onTap: () => router.replace([R(N.jobDone, flag: store.lateWash)]))),
      children: [
        const SizedBox(height: 8),
        WhatsAppPhotoCard(orderId: store.current.id, stage: 'after'),
        Row(crossAxisAlignment: CrossAxisAlignment.start, children: [Expanded(child: slot(0)), const SizedBox(width: 14), Expanded(child: slot(1))]),
        const SizedBox(height: 14),
        Row(crossAxisAlignment: CrossAxisAlignment.start, children: [Expanded(child: slot(2)), const SizedBox(width: 14), Expanded(child: slot(3))]),
        if (store.lowSignal || store.offline || (store.isLive ? store.syncPending : progress.any((p) => p < 1)))
          Padding(
            padding: const EdgeInsets.only(top: 16),
            child: WBanner(
              tone: Tone.wait,
              icon: WIcon.wifiOff,
              title: store.t('Weak signal.', 'कमज़ोर सिग्नल।', 'బలహీన సిగ్నల్.'),
              text: store.t('Photos are saved on your phone and will send by themselves. You can start the next job.', 'फ़ोटो फ़ोन में सेव हैं और अपने आप चली जाएंगी। आप अगला काम शुरू कर सकते हैं।', 'ఫోటోలు ఫోన్‌లో సేవ్ అయ్యాయి, అవే పంపబడతాయి. మీరు తదుపరి పని మొదలుపెట్టవచ్చు.'),
            ),
          ),
      ],
    );
  }
}

// MARK: W38 Shine done (W38b late)

class JobDoneScreen extends StatelessWidget {
  const JobDoneScreen({super.key, this.late = false});
  final bool late;
  @override
  Widget build(BuildContext context) {
    final store = context.store, router = context.router;
    final pay = store.current.pay;
    // 16 Dec 2026 (Aman): a payroll Captain (or a job the team planned) is on salary: the screen
    // says the job is done, with no money. Changes at once when the admin flips the switch.
    final salaried = store.payrollCaptain || CaptainStore.isTeamJob(store.liveOrders[store.current.id] ?? const {});
    return WScreen(
      gutter: WSpace.gutterCaptain,
      header: const SizedBox(height: 40),
      footer: WFooter(
        child: WButton(store.t('Next job', 'अगला काम', 'తదుపరి పని'), size: ButtonSize.captain, onTap: () {
          if (store.isLive) {
            store.shots.clear();
          } else {
            store.finishJob();
          }
          store.set(() => store.lateWash = false);
          router.home();
          router.tab = 1;
        }),
      ),
      children: [
        const SizedBox(height: 50),
        Center(child: WStateCircle(late ? WIcon.clock : WIcon.sparkle, tone: late ? Tone.wait : Tone.ok, size: 112)),
        const SizedBox(height: 12),
        WText(salaried ? store.t('Job done successfully!', 'काम सफलतापूर्वक पूरा!', 'పని విజయవంతంగా పూర్తైంది!') : late ? store.t('Done, 12 min late', 'हो गया, 12 मिनट लेट', 'పూర్తైంది, 12 నిమిషాలు ఆలస్యం') : store.t('Shine done!', 'चमक गई!', 'మెరిసింది!'), WType.section, weight: semibold, size: 24, align: TextAlign.center),
        const SizedBox(height: 12),
        WBody(
          salaried ? store.t('Great work. The photos are saved for the customer and the WashKrew team.', 'बहुत बढ़िया। फ़ोटो ग्राहक और WashKrew टीम के लिए सेव हो गईं।', 'చాలా బాగుంది. ఫోటోలు కస్టమర్ మరియు WashKrew టీమ్ కోసం సేవ్ అయ్యాయి.') : late ? store.t('Try to start earlier next time.', 'अगली बार जल्दी शुरू करें।', 'తదుపరిసారి ముందుగా మొదలుపెట్టండి.') : store.isLive ? store.t('Owner checks the photos. Payouts are confirmed separately.', 'मालिक फ़ोटो देखेंगे। भुगतान की पुष्टि अलग से होगी।', 'యజమాని ఫోటోలు చూస్తారు. చెల్లింపు వేరుగా నిర్ధారిస్తారు.') : store.t('Owner checks the photos. Money comes tonight before 12.', 'मालिक फ़ोटो देखेंगे। पैसे आज रात 12 बजे से पहले आएंगे।', 'యజమాని ఫోటోలు చూస్తారు. డబ్బు ఈ రాత్రి 12 లోపు వస్తుంది.'),
          center: true,
        ),
        const SizedBox(height: 26),
        WhatsAppPhotoCard(orderId: store.current.id, stage: 'after'),
        if (salaried)
          const SizedBox.shrink()
        else if (late)
          WKeyValueCard(rows: [
            (store.t('Pay', 'कमाई', 'చెల్లింపు'), Fmt.rupees(pay)),
            (store.t('Late 12 min', '12 मिनट लेट', '12 నిమిషాల ఆలస్యం'), '−₹12'),
            (store.t('You get', 'आपको मिलेंगे', 'మీకు వచ్చేది'), Fmt.rupees(pay - 12)),
          ], boldLast: true)
        else
          WCard(
            padding: 20,
            child: Column(children: [
              WText(store.t('This job', 'यह काम', 'ఈ పని'), WType.caption),
              const SizedBox(height: 6),
              WText(Fmt.rupees(pay), WType.bigMoney, mono: true),
              const SizedBox(height: 6),
              WBadge(store.t('Waiting for owner', 'मालिक का इंतज़ार', 'యజమాని కోసం వేచి ఉంది'), tone: Tone.wait, icon: WIcon.clock),
            ]),
          ),
      ],
    );
  }
}
