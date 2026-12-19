# Proof-of-Kill certificate 97b1fd9ffa329adf16af9b7f4a4fe7a741e2992273d3e9a43eaaee6e92024c4d

**PROVISIONAL**: no passing external result for the final commit is recorded yet.

Campaign `day2-isin`, item `wi_fa0fea1429ca1d78`, class `org.apache.commons.validator.routines.ISINValidator`, method `checkCode`.
Target https://github.com/Farhan7-tech/commons-validator (upstream https://github.com/apache/commons-validator), base commit `75d197070fe8e640b02518065ca4d2ee997df575`, final candidate commit `78f85ddc2d44c4cf63d39b4e5611ca318a8ef789`, production tree `2ae10537f359670918b2992f60251603db4e3de6`.

## What this certificate shows

The test file `src/test/java/org/apache/commons/validator/routines/ISINValidatorGraveyardTest.java` (sha256 `e117714c13115f3cdf1db85fc0b62eab4242a34e49b764a3c959faf33b7bf8b5`) was added on top of unmodified production code.
It passed on all 3 original runs and the full suite, and with it PIT reports the 3 mutation(s) below as KILLED by a named test, where the original tests left them alive or uncovered.
Each claimed mutation is a specific, deliberate change to the compiled production code that the old tests did not notice. The new test notices it.

## What it does not show

- It does not show the production code is correct in general; it shows these specific behaviours are now checked.
- The audit below is a language model's judgement (label llm-judgement). A matching quote proves the text exists in the pinned source; whether it supports the expected value is an opinion.
- A surviving mutation is a test-coverage finding, not a confirmed defect.
- The external block is recorded text, not authenticated by the certificate id.

## Claimed mutations

- `0359024674` in `org.apache.commons.validator.routines.ISINValidator.checkCode(Ljava/lang/String;)Z`, line 451, `org.pitest.mutationtest.engine.gregor.mutators.ConditionalsBoundaryMutator`
  - change: changed conditional boundary
  - without the new test: SURVIVED; with it: KILLED
  - killing tests: `org.apache.commons.validator.routines.ISINValidatorGraveyardTest.[engine:junit-jupiter]/[class:org.apache.commons.validator.routines.ISINValidatorGraveyardTest]/[method:testFirstSpecialCodeAaIsAccepted()]`
- `b192f9ce02` in `org.apache.commons.validator.routines.ISINValidator.checkCode(Ljava/lang/String;)Z`, line 451, `org.pitest.mutationtest.engine.gregor.mutators.RemoveConditionalMutator_ORDER_ELSE`
  - change: removed conditional - replaced comparison check with false
  - without the new test: SURVIVED; with it: KILLED
  - killing tests: `org.apache.commons.validator.routines.ISINValidatorGraveyardTest.[engine:junit-jupiter]/[class:org.apache.commons.validator.routines.ISINValidatorGraveyardTest]/[method:testUnlistedCountryWithCorrectCheckDigitIsRejected()]`
- `157be33454` in `org.apache.commons.validator.routines.ISINValidator.checkCode(Ljava/lang/String;)Z`, line 451, `org.pitest.mutationtest.engine.gregor.mutators.returns.BooleanTrueReturnValsMutator`
  - change: replaced boolean return with true for org/apache/commons/validator/routines/ISINValidator::checkCode
  - without the new test: SURVIVED; with it: KILLED
  - killing tests: `org.apache.commons.validator.routines.ISINValidatorGraveyardTest.[engine:junit-jupiter]/[class:org.apache.commons.validator.routines.ISINValidatorGraveyardTest]/[method:testUnlistedCountryWithCorrectCheckDigitIsRejected()]`

## Remaining mutations of the cluster

- `c664437c74` in `org.apache.commons.validator.routines.ISINValidator.checkCode(Ljava/lang/String;)Z`, line 451, `org.pitest.mutationtest.engine.gregor.mutators.ConditionalsBoundaryMutator`
  - change: changed conditional boundary
  - without the new test: SURVIVED; with it: SURVIVED
  - killing tests: none

## Runs

- original run 1: 3 run, 0 failures, 0 errors, 0 skipped
- original run 2: 3 run, 0 failures, 0 errors, 0 skipped
- original run 3: 3 run, 0 failures, 0 errors, 0 skipped
- full suite: 3302 run, 0 failures, 0 errors, 3 skipped, exit code 0

## Verifier

Image `sha256:1266964b24bb88e1a6e6d95529694652de93bf16d28c7a2604320f53c96ff3f5` on base `sha256:193ed19a4806b4bbad65b2e8a2a9bbf901b6e216eb0d5761c70c2c4537cd53d7`; Dockerfile sha256 `7b87861e8c057993767153ab2bee5e975ba8de18e94ce40ecbd426b08c8dca6a`, job sha256 `ff8bc3e6d8ea35caf45cfa18b219b3b4822b31469b77c51495320cef95bf1368`.
JDK openjdk version "21.0.7" 2025-04-15 LTS, Maven Apache Maven 3.9.10 (5f519b97e944483d878815739f519b2eade0a91d), PIT 1.31.0, junit plugin 1.2.3, mutators `DEFAULTS`.
Commands:
- `run --name gs-verify-original --rm -i --entrypoint bash --network none --read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit 512 --memory 2500m --cpus 4 --user 10001 --tmpfs /work:rw,exec,size=1500m,uid=10001,mode=0700 --tmpfs /tmp:rw,exec,size=64m -e HOME=/work/tmp sha256:1266964b24bb88e1a6e6d95529694652de93bf16d28c7a2604320f53c96ff3f5 /opt/verifier/job.sh original ISINValidatorGraveyardTest`
- `run --name gs-verify-suite --rm -i --entrypoint bash --network none --read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit 512 --memory 2500m --cpus 4 --user 10001 --tmpfs /work:rw,exec,size=1500m,uid=10001,mode=0700 --tmpfs /tmp:rw,exec,size=64m -e HOME=/work/tmp sha256:1266964b24bb88e1a6e6d95529694652de93bf16d28c7a2604320f53c96ff3f5 /opt/verifier/job.sh suite`
- `run --name gs-verify-pit --rm -i --entrypoint bash --network none --read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit 512 --memory 2500m --cpus 4 --user 10001 --tmpfs /work:rw,exec,size=1500m,uid=10001,mode=0700 --tmpfs /tmp:rw,exec,size=64m -e HOME=/work/tmp sha256:1266964b24bb88e1a6e6d95529694652de93bf16d28c7a2604320f53c96ff3f5 /opt/verifier/job.sh pit org.apache.commons.validator.routines.ISINValidator`

## Audit (llm-judgement, model `claude-opus-5-5`)

Overall: SUPPORTED.
- `A1` (test line 40): `assertTrue(VALIDATOR_FALSE.isValid("AB0000000005"), "check digit must be correct")`
  - expected value: `Without country checking, AB0000000005 is accepted because it matches the ISIN format and its check digit is correct.`
  - judgement: SUPPORTED. The independent check-digit facts say AB0000000005 satisfies the ISIN check. The string is 2 letters, then 9 alphanumeric characters, then a numeric check digit. The non-country-checking validator does not look at the prefix, so the string should be valid.
  - quote from javadoc `src/main/java/org/apache/commons/validator/routines/ISINValidator.java` at `Javadoc of ISIN_VALIDATOR_FALSE`, revision `75d197070fe8e640b02518065ca4d2ee997df575`, sha256 `d8ffcff912f74d64640fc607359482ed7150de646ce6e3b5e3c152d1a88a7d83`: `ISIN Code Validator (no countryCode check)`
  - quote from javadoc `src/main/java/org/apache/commons/validator/routines/ISINValidator.java` at `class Javadoc`, revision `75d197070fe8e640b02518065ca4d2ee997df575`, sha256 `d8ffcff912f74d64640fc607359482ed7150de646ce6e3b5e3c152d1a88a7d83`: `ISINs consist of two alphabetic characters,`
  - quote from specification `https://en.wikipedia.org/w/index.php?title=International_Securities_Identification_Number&oldid=1361719201` at `Examples - Apple, Inc.`, revision `1361719201`, sha256 `ec2a63da4b51fa12ea6226144fcd08994b07e449cedcf918c6ae737b9a07a5f0`: `The check digit is calculated using the Luhn algorithm.`
- `A2` (test line 41): `assertFalse(VALIDATOR_TRUE.isValid("AB0000000005"))`
  - expected value: `With country checking, AB0000000005 is rejected because AB is not an ISO 3166-1 alpha-2 code.`
  - judgement: SUPPORTED. The existing test names AB as an invalid country code. However, its sample AB0000000006 has a wrong check digit (the facts show 5 is correct), so that test may only reject it for the check digit. This test uses a correct check digit, so the country check alone does the rejecting. AB is not among the user-assigned codes either. Because the check digit is valid, rejection must come from the country check, which the Javadoc and the established test comment support.
  - quote from established-test `src/test/java/org/apache/commons/validator/routines/ISINValidatorTest.java` at `ISINValidatorTest invalidFormatTrue`, revision `75d197070fe8e640b02518065ca4d2ee997df575`, sha256 `f6479c31a017de13d419f2f905edff431022102c64ca9990bff38f0c1727989f`: `private final String[] invalidFormatTrue = { "AB0000000006", // Invalid country code`
  - quote from javadoc `src/main/java/org/apache/commons/validator/routines/ISINValidator.java` at `Javadoc of ISIN_VALIDATOR_TRUE`, revision `75d197070fe8e640b02518065ca4d2ee997df575`, sha256 `d8ffcff912f74d64640fc607359482ed7150de646ce6e3b5e3c152d1a88a7d83`: `ISIN Code Validator (with countryCode check)`
  - quote from specification `https://en.wikipedia.org/w/index.php?title=ISO_3166-1_alpha-2&oldid=1389478937` at `User-assigned code elements`, revision `1389478937`, sha256 `63b7955031d39684edec381b0a64e88f012f6a813706f28f7e8ab9ba2b7685df`: `The following alpha-2 codes can be user-assigned: AA, QM to QZ, XA to XZ, and ZZ.`
- `A3` (test line 49): `assertTrue(VALIDATOR_TRUE.isValid("AD0000000003"))`
  - expected value: `With country checking, AD0000000003 (Andorra prefix, correct check digit) is accepted.`
  - judgement: SUPPORTED. The check-digit facts confirm AD0000000003 satisfies the ISIN check. AD is the officially assigned ISO 3166-1 alpha-2 code for Andorra. That is general knowledge: the reference text does not include the code table, so no source here quotes it. The Javadoc says the prefix is an ISO 3166-1 alpha-2 country code, so the string should be valid with the country check on.
  - quote from javadoc `src/main/java/org/apache/commons/validator/routines/ISINValidator.java` at `class Javadoc`, revision `75d197070fe8e640b02518065ca4d2ee997df575`, sha256 `d8ffcff912f74d64640fc607359482ed7150de646ce6e3b5e3c152d1a88a7d83`: `which are the ISO 3166-1 alpha-2 code for the issuing country,`
  - quote from javadoc `src/main/java/org/apache/commons/validator/routines/ISINValidator.java` at `Javadoc of SPECIALS`, revision `75d197070fe8e640b02518065ca4d2ee997df575`, sha256 `d8ffcff912f74d64640fc607359482ed7150de646ce6e3b5e3c152d1a88a7d83`: `All codes from ISO 3166-1 alpha-2 except unassigned code elements.`
- `A4` (test line 57): `assertTrue(VALIDATOR_FALSE.isValid("AA0000000006"), "check digit must be correct")`
  - expected value: `Without country checking, AA0000000006 is accepted because its format and check digit are correct.`
  - judgement: SUPPORTED. The check-digit facts say AA0000000006 satisfies the ISIN check, and its format is valid. The validator without country checking should therefore accept it.
  - quote from javadoc `src/main/java/org/apache/commons/validator/routines/ISINValidator.java` at `Javadoc of ISIN_VALIDATOR_FALSE`, revision `75d197070fe8e640b02518065ca4d2ee997df575`, sha256 `d8ffcff912f74d64640fc607359482ed7150de646ce6e3b5e3c152d1a88a7d83`: `ISIN Code Validator (no countryCode check)`
  - quote from specification `https://en.wikipedia.org/w/index.php?title=International_Securities_Identification_Number&oldid=1361719201` at `Examples - Apple, Inc.`, revision `1361719201`, sha256 `ec2a63da4b51fa12ea6226144fcd08994b07e449cedcf918c6ae737b9a07a5f0`: `The check digit is calculated using the Luhn algorithm.`
- `A5` (test line 58): `assertTrue(VALIDATOR_TRUE.isValid("AA0000000006"))`
  - expected value: `With country checking, AA0000000006 is accepted because AA is a user-assigned ISO 3166-1 alpha-2 code element.`
  - judgement: SUPPORTED. AA is a user-assigned code element, not an unassigned one, so it falls within the codes the Javadoc says are accepted. The established test already accepts other user-assigned prefixes (XA, XB, XC, QS, QT, QW, XS) with country checking on. The check-digit facts confirm the check digit is correct.
  - quote from specification `https://en.wikipedia.org/w/index.php?title=ISO_3166-1_alpha-2&oldid=1389478937` at `User-assigned code elements`, revision `1389478937`, sha256 `63b7955031d39684edec381b0a64e88f012f6a813706f28f7e8ab9ba2b7685df`: `The following alpha-2 codes can be user-assigned: AA, QM to QZ, XA to XZ, and ZZ.`
  - quote from javadoc `src/main/java/org/apache/commons/validator/routines/ISINValidator.java` at `Javadoc of SPECIALS`, revision `75d197070fe8e640b02518065ca4d2ee997df575`, sha256 `d8ffcff912f74d64640fc607359482ed7150de646ce6e3b5e3c152d1a88a7d83`: `All codes from ISO 3166-1 alpha-2 except unassigned code elements.`
  - quote from established-test `src/test/java/org/apache/commons/validator/routines/ISINValidatorTest.java` at `ISINValidatorTest validFormat (used in testIsValidTrue)`, revision `75d197070fe8e640b02518065ca4d2ee997df575`, sha256 `f6479c31a017de13d419f2f905edff431022102c64ca9990bff38f0c1727989f`: `"XB0000000008",`

## Tirion and cost

Writer session `sess_d8a86e36070a8b7d`, served model(s): `claude-haiku-5-5`, `claude-sonnet-5-5`.
- triager: 6 call(s), USD 0.163997
- writer: 1 call(s), USD 0.100775
- auditor: 1 call(s), USD 0.155083

## External

External verification (SonarQube): **unavailable** (SonarQube has not analysed this commit yet; the certificate is provisional).

## Replay

Run `scripts/verify-certificate.sh <this directory name>`. It prints three separate results: INTEGRITY (hashes and archived evidence), REPRODUCED (rebuild and rerun in the verifier) and EXTERNAL (the recorded SonarQube result). A hash match alone never counts as reproduced.

## Artifacts

- `artifacts/Dockerfile` sha256 `7b87861e8c057993767153ab2bee5e975ba8de18e94ce40ecbd426b08c8dca6a`
- `artifacts/audit.json` sha256 `f216816a8601e76826a9cb34cdd9f85b551baf97a70ecc74db5b18b6b9a1b2fd`
- `artifacts/baseline-class.json` sha256 `fa35bdeb998d5e19884dcca0e1d0102b5b2aaaa376845d68e522e32228e246b7`
- `artifacts/candidate-test.java` sha256 `e117714c13115f3cdf1db85fc0b62eab4242a34e49b764a3c959faf33b7bf8b5`
- `artifacts/candidate.patch` sha256 `578ae149e2757ae580aa7977e7f73f88590895ba0249fee68ecd4bf20a8f0678`
- `artifacts/job.sh` sha256 `ff8bc3e6d8ea35caf45cfa18b219b3b4822b31469b77c51495320cef95bf1368`
- `artifacts/sources/source-1.txt` sha256 `d8ffcff912f74d64640fc607359482ed7150de646ce6e3b5e3c152d1a88a7d83`
- `artifacts/sources/source-2.txt` sha256 `ec2a63da4b51fa12ea6226144fcd08994b07e449cedcf918c6ae737b9a07a5f0`
- `artifacts/sources/source-3.txt` sha256 `f6479c31a017de13d419f2f905edff431022102c64ca9990bff38f0c1727989f`
- `artifacts/sources/source-4.txt` sha256 `63b7955031d39684edec381b0a64e88f012f6a813706f28f7e8ab9ba2b7685df`
- `artifacts/surefire/original-1.txt` sha256 `d3db0b41255b80bf6c591b2f1afca1691185f8ef1897708b5ded5cb484e7c067`
- `artifacts/surefire/original-2.txt` sha256 `d3db0b41255b80bf6c591b2f1afca1691185f8ef1897708b5ded5cb484e7c067`
- `artifacts/surefire/original-3.txt` sha256 `d3db0b41255b80bf6c591b2f1afca1691185f8ef1897708b5ded5cb484e7c067`
- `artifacts/surefire/suite.txt` sha256 `808f0a459db46644d7da4caeac73f74dcff53f20f6d07747b053df26271a8756`
- `artifacts/verification-pit.xml` sha256 `29d96fc65481ffaffe851908c9cdf1b8da7c1605a5dcec16995b445327e6daf8`
