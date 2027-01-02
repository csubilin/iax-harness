; File associations for the bundled IAX native viewers. The classes root is
; overridable so installer tests never touch the real Software\Classes keys.
!define /ifndef DSH_FILE_CLASSES_KEY "Software\Classes"
!define /ifndef DSH_IAX_VIEWER_DIR "resources\iax-native\win-x64"

!macro dshRegisterFileAssociation ProgId Exe Label
  WriteRegStr SHELL_CONTEXT "${DSH_FILE_CLASSES_KEY}\${ProgId}" "" "${Label}"
  WriteRegStr SHELL_CONTEXT "${DSH_FILE_CLASSES_KEY}\${ProgId}\DefaultIcon" "" '"$INSTDIR\${DSH_IAX_VIEWER_DIR}\${Exe}",0'
  WriteRegStr SHELL_CONTEXT "${DSH_FILE_CLASSES_KEY}\${ProgId}\shell\open\command" "" '"$INSTDIR\${DSH_IAX_VIEWER_DIR}\${Exe}" "%1"'
!macroend

!macro dshRegisterFileExtension Ext ProgId
  WriteRegStr SHELL_CONTEXT "${DSH_FILE_CLASSES_KEY}\${Ext}" "" "${ProgId}"
  WriteRegNone SHELL_CONTEXT "${DSH_FILE_CLASSES_KEY}\${Ext}\OpenWithProgids" "${ProgId}"
!macroend

!macro dshRegisterFileAssociations
  !insertmacro dshRegisterFileAssociation "IAX.Drawing" "IaxDrawing.exe" "IAX Drawing"
  !insertmacro dshRegisterFileAssociation "IAX.Mining" "IamMining.exe" "IAX Mining Project"
  !insertmacro dshRegisterFileAssociation "IAX.Pdf" "IaxPdf.exe" "IAX PDF 3D"
  !insertmacro dshRegisterFileAssociation "IAX.Civil" "IacCivil.exe" "IAX Civil Project"
  !insertmacro dshRegisterFileAssociation "IAX.Architecture" "IaaArchitecture.exe" "IAX Architecture Project"
  !insertmacro dshRegisterFileExtension ".iaxp" "IAX.Drawing"
  !insertmacro dshRegisterFileExtension ".iam" "IAX.Mining"
  !insertmacro dshRegisterFileExtension ".iamh" "IAX.Mining"
  !insertmacro dshRegisterFileExtension ".pdf" "IAX.Pdf"
  !insertmacro dshRegisterFileExtension ".iac" "IAX.Civil"
  !insertmacro dshRegisterFileExtension ".iach" "IAX.Civil"
  !insertmacro dshRegisterFileExtension ".iaa" "IAX.Architecture"
  !insertmacro dshRegisterFileExtension ".iaah" "IAX.Architecture"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro dshUnregisterFileAssociation ProgId Exe
  ReadRegStr $0 SHELL_CONTEXT "${DSH_FILE_CLASSES_KEY}\${ProgId}\shell\open\command" ""
  ${If} $0 == '"$INSTDIR\${DSH_IAX_VIEWER_DIR}\${Exe}" "%1"'
    DeleteRegKey SHELL_CONTEXT "${DSH_FILE_CLASSES_KEY}\${ProgId}"
  ${EndIf}
!macroend

!macro dshUnregisterFileExtension Ext ProgId Exe
  ReadRegStr $0 SHELL_CONTEXT "${DSH_FILE_CLASSES_KEY}\${ProgId}\shell\open\command" ""
  ${If} $0 == '"$INSTDIR\${DSH_IAX_VIEWER_DIR}\${Exe}" "%1"'
    ReadRegStr $0 SHELL_CONTEXT "${DSH_FILE_CLASSES_KEY}\${Ext}" ""
    ${If} $0 == "${ProgId}"
      DeleteRegValue SHELL_CONTEXT "${DSH_FILE_CLASSES_KEY}\${Ext}" ""
    ${EndIf}
    DeleteRegValue SHELL_CONTEXT "${DSH_FILE_CLASSES_KEY}\${Ext}\OpenWithProgids" "${ProgId}"
    DeleteRegKey /ifempty SHELL_CONTEXT "${DSH_FILE_CLASSES_KEY}\${Ext}\OpenWithProgids"
    DeleteRegKey /ifempty SHELL_CONTEXT "${DSH_FILE_CLASSES_KEY}\${Ext}"
  ${EndIf}
!macroend

!macro dshUnregisterFileAssociations
  ; Extensions first: their ownership check reads the ProgID still present.
  !insertmacro dshUnregisterFileExtension ".iaxp" "IAX.Drawing" "IaxDrawing.exe"
  !insertmacro dshUnregisterFileExtension ".iam" "IAX.Mining" "IamMining.exe"
  !insertmacro dshUnregisterFileExtension ".iamh" "IAX.Mining" "IamMining.exe"
  !insertmacro dshUnregisterFileExtension ".pdf" "IAX.Pdf" "IaxPdf.exe"
  !insertmacro dshUnregisterFileExtension ".iac" "IAX.Civil" "IacCivil.exe"
  !insertmacro dshUnregisterFileExtension ".iach" "IAX.Civil" "IacCivil.exe"
  !insertmacro dshUnregisterFileExtension ".iaa" "IAX.Architecture" "IaaArchitecture.exe"
  !insertmacro dshUnregisterFileExtension ".iaah" "IAX.Architecture" "IaaArchitecture.exe"
  !insertmacro dshUnregisterFileAssociation "IAX.Drawing" "IaxDrawing.exe"
  !insertmacro dshUnregisterFileAssociation "IAX.Mining" "IamMining.exe"
  !insertmacro dshUnregisterFileAssociation "IAX.Pdf" "IaxPdf.exe"
  !insertmacro dshUnregisterFileAssociation "IAX.Civil" "IacCivil.exe"
  !insertmacro dshUnregisterFileAssociation "IAX.Architecture" "IaaArchitecture.exe"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend
