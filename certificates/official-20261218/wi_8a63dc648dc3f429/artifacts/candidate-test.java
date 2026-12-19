/*
 * Licensed to the Apache Software Foundation (ASF) under one or more
 * contributor license agreements.  See the NOTICE file distributed with
 * this work for additional information regarding copyright ownership.
 * The ASF licenses this file to You under the Apache License, Version 2.0
 * (the "License"); you may not use this file except in compliance with
 * the License.  You may obtain a copy of the License at
 *
 *      https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
package org.apache.commons.validator.routines;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.apache.commons.validator.routines.checkdigit.ISINCheckDigit;
import org.junit.jupiter.api.Test;

/**
 * Tests the country code check of {@link ISINValidator}.
 */
class ISINValidatorGraveyardTest {

    // Contract: Javadoc of ISIN_VALIDATOR_TRUE ("ISIN Code Validator (with countryCode check)") and of validate
    // ("A valid ISIN code if valid, otherwise null"): with the country check on, an unknown prefix ("AB" is not an
    // assigned ISO 3166-1 code nor a listed special) must be rejected even when the check digit is correct.
    @Test
    void testUnknownCountryCodeWithValidCheckDigitIsRejectedWhenCheckingCountry() throws Exception {
        final String base = "AB00000000";
        final String code = base + "0" + ISINCheckDigit.ISIN_CHECK_DIGIT.calculate(base + "0");
        assertTrue(ISINValidator.getInstance(false).isValid(code), "valid without country check");
        assertFalse(ISINValidator.getInstance(true).isValid(code), "unknown country code must be rejected");
    }

    // Contract: Javadoc of SPECIALS ("All codes from ISO 3166-1 alpha-2 except unassigned code elements"), which
    // lists "AA" as a user-assigned code; with the country check on, such an ISIN with a valid check digit is valid.
    @Test
    void testFirstSpecialCodeAAIsAcceptedWhenCheckingCountry() throws Exception {
        final String base = "AA000000000";
        final String code = base + ISINCheckDigit.ISIN_CHECK_DIGIT.calculate(base);
        assertTrue(ISINValidator.getInstance(true).isValid(code));
    }
}
