; Tauri NSIS 설치 프로그램 후크 (tauri.conf.json → bundle.windows.nsis.installerHooks)

; 바탕화면 바로가기 두 개를 설치하자마자 만든다.
;   Services Dashboard          앱 실행
;   Services Dashboard 업데이트  앱을 --update로 실행: 새 버전을 확인하고, 있으면 설치할지 묻는다 (src/update.rs UPDATE_ARG)
; 기본 설치 프로그램은 마침 화면의 '바탕화면 바로가기 만들기'를 눌러야 앱 바로가기만 만들고, 앱 안 업데이트(/UPDATE)에서는 만들지 않는다.
; - 직접 설치할 때는 늘 만든다 (이미 있으면 덮어씀).
; - 앱 안 업데이트에서는 아직 한 번도 만든 적이 없을 때만 만든다. 사용자가 지운 바로가기를 업데이트마다 되살리지 않는다.
;   만든 적이 있는지는 레지스트리 값(DesktopShortcut, UpdateShortcut)으로 안다.
; - /NS(바로가기 없이 설치)를 주면 만들지 않는다.
!macro NSIS_HOOK_POSTINSTALL
  ${If} $NoShortcutMode <> 1
    ReadRegStr $R9 SHCTX "${MANUPRODUCTKEY}" "DesktopShortcut"
    ${If} $UpdateMode <> 1
    ${OrIf} $R9 == ""
      CreateShortcut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro SetLnkAppUserModelId "$DESKTOP\${PRODUCTNAME}.lnk"
      WriteRegStr SHCTX "${MANUPRODUCTKEY}" "DesktopShortcut" "1"
    ${EndIf}

    ReadRegStr $R9 SHCTX "${MANUPRODUCTKEY}" "UpdateShortcut"
    ${If} $UpdateMode <> 1
    ${OrIf} $R9 == ""
      CreateShortcut "$DESKTOP\${PRODUCTNAME} 업데이트.lnk" "$INSTDIR\${MAINBINARYNAME}.exe" "--update" "$INSTDIR\${MAINBINARYNAME}.exe" 0 SW_SHOWNORMAL "" "새 버전을 확인하고 업데이트합니다"
      WriteRegStr SHCTX "${MANUPRODUCTKEY}" "UpdateShortcut" "1"
    ${EndIf}
  ${EndIf}
!macroend

; 앱을 지울 때 '업데이트' 바로가기도 지운다 (앱 바로가기는 기본 제거 프로그램이 지움). 업데이트 중에는 그대로 둔다.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    !insertmacro IsShortcutTarget "$DESKTOP\${PRODUCTNAME} 업데이트.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $0
    ${If} $0 = 1
      Delete "$DESKTOP\${PRODUCTNAME} 업데이트.lnk"
    ${EndIf}
  ${EndIf}
!macroend
